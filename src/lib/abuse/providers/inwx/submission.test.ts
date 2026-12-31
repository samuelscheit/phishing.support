import { describe, expect, test } from "bun:test";

import { BrowserFormError, type BrowserFormField, type BrowserFormResponse } from "../kit/browser_form";
import { verifiedPrepare } from "../kit/testing";
import { sha256Hex } from "../../../util/hash";
import type { AbuseArtifact } from "../../schema";
import {
	ProviderSubmissionNotSentError,
	ProviderSubmissionRejectedError,
	ProviderSubmissionRetryLaterError,
} from "../submission_contracts";
import { getProviderSubmissionProviderForMailbox, getProviderSubmissionProviderForRegistrarId } from "../submission_registry_default";
import { INWX_PROVIDER } from "./definition";
import { inwxConfirmationIds, inwxProvider } from "./index";
import { buildInwxSubmissionPayload, inwxReportKind, storedInwxSubmissionPayload } from "./payload";
import {
	inwxDraft,
	inwxSubmissionFields,
	mountInwxCaptchaWidget,
	prepareInwxExternalSubmission as rawPrepareInwxExternalSubmission,
	submitInwxSubmission,
	type InwxBrowserSession,
	type InwxDependencies,
} from "./submission";

const prepareInwxExternalSubmission = verifiedPrepare(inwxDraft, rawPrepareInwxExternalSubmission);

// A minimal valid PNG: the evidence contract checks magic bytes and digest.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
function pngArtifact(id: bigint, bytes: Buffer = PNG, name = "website.png"): AbuseArtifact {
	return {
		id,
		reportId: 9n,
		name,
		kind: "user_evidence_original",
		mimeType: "image/png",
		sha256: sha256Hex(bytes),
		size: bytes.byteLength,
		blob: bytes,
		metadata: {},
		createdAt: new Date(),
	} as unknown as AbuseArtifact;
}
const artifact = pngArtifact(77n);

const SUBMISSION = 387603326155363971n;

function routeContext(options: {
	allegationCategory?: "phishing" | "malware";
	legalBrandUrl?: string | null;
	target?: string;
	observedUrls?: string[];
	evidenceArtifacts?: AbuseArtifact[];
	version?: string;
	targetType?: string;
} = {}) {
	return async () => ({
		route: {
			id: 5n,
			routeType: "provider_submission",
			providerRegistryKey: "inwx",
			providerDefinitionVersion: options.version ?? INWX_PROVIDER.version,
			providerDefinitionHash: INWX_PROVIDER.contentHash,
		},
		report: {
			id: 9n,
			submissionId: SUBMISSION,
			allegationCategory: options.allegationCategory ?? "phishing",
			legalBrandUrl: options.legalBrandUrl === undefined ? "https://www.sparkasse.de/" : options.legalBrandUrl,
			description: "Captured evidence indicates that login-sparkasse-secure.de impersonates Sparkasse with a credential-collection login form.",
		},
		target: {
			normalizedTarget: options.target ?? "login-sparkasse-secure.de",
			targetType: options.targetType ?? "domain",
			observedUrls: options.observedUrls ?? ["https://login-sparkasse-secure.de/auth/login"],
		},
		evidenceArtifacts: options.evidenceArtifacts ?? [artifact],
		targets: [],
	}) as never;
}

type SessionCall =
	| { kind: "request"; method: string; url: string; json?: unknown }
	| { kind: "evaluate"; argument: unknown }
	| { kind: "captcha"; captchaKind: string; widgetSelector?: string }
	| { kind: "postForm"; url: string; fields: readonly BrowserFormField[] };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): BrowserFormResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return { status, text, json: typeof body === "string" ? undefined : body, headers };
}

function inwxBrowser(handlers: {
	domainCheck?: () => BrowserFormResponse;
	captchaToken?: () => Promise<string> | string;
	postForm?: () => BrowserFormResponse;
}) {
	const calls: SessionCall[] = [];
	let opened = 0;
	let closed = 0;
	const session: InwxBrowserSession = {
		request: async (init) => {
			calls.push({ kind: "request", method: init.method, url: init.url, json: init.json });
			if (!handlers.domainCheck) throw new Error(`unexpected request ${init.url}`);
			return handlers.domainCheck();
		},
		evaluate: async (_fn, argument) => {
			calls.push({ kind: "evaluate", argument });
			return undefined as never;
		},
		waitForCaptchaToken: async (captchaKind, options) => {
			calls.push({ kind: "captcha", captchaKind, ...(options?.widgetSelector ? { widgetSelector: options.widgetSelector } : {}) });
			if (!handlers.captchaToken) throw new Error("unexpected captcha wait");
			return handlers.captchaToken();
		},
		postForm: async (url, fields) => {
			calls.push({ kind: "postForm", url, fields });
			if (!handlers.postForm) throw new Error(`unexpected postForm ${url}`);
			return handlers.postForm();
		},
		close: async () => {
			closed++;
		},
	};
	return {
		calls,
		session,
		openForm: async () => {
			opened++;
			return session;
		},
		opened: () => opened,
		closed: () => closed,
	};
}

function prepareDraft(options: Parameters<typeof routeContext>[0] = {}) {
	return inwxDraft.prepare({ routeId: 5n, payload: {} }, { loadRouteContext: routeContext(options) });
}

async function readyPayload(options: Parameters<typeof routeContext>[0] = {}) {
	const prepared = await prepareDraft(options);
	if (prepared.outcome !== "ready") throw new Error(`not ready: ${prepared.reason}`);
	return prepared.payload;
}

describe("INWX abuse report form", () => {
	test("INWX's registrar ID and retired abuse mailboxes select its form, and nothing else does", () => {
		expect(getProviderSubmissionProviderForRegistrarId(1420)?.definition.key).toBe("inwx");
		for (const registrarId of [1419, 1421]) expect(getProviderSubmissionProviderForRegistrarId(registrarId)?.definition.key).not.toBe("inwx");
		expect(getProviderSubmissionProviderForMailbox("abuse@inwx.com")?.definition.key).toBe("inwx");
		expect(getProviderSubmissionProviderForMailbox("abuse@inwx.de")?.definition.key).toBe("inwx");
		expect(getProviderSubmissionProviderForMailbox("support@inwx.com")?.definition.key).not.toBe("inwx");
	});

	test("a phishing report checks domain ownership and obtains an mCaptcha token before the marker, then files one multipart POST to /api/v1/abuse", async () => {
		const payload = await readyPayload();
		const stored = storedInwxSubmissionPayload(payload)!;
		expect(stored).toMatchObject({
			target: { host: "login-sparkasse-secure.de", domain: "login-sparkasse-secure.de" },
			report: {
				kind: "phishing",
				categorySlug: "phishing",
				urls: ["https://login-sparkasse-secure.de/auth/login"],
			},
			evidence: { artifactId: "77", mimeType: "image/png" },
		});

		const browser = inwxBrowser({
			domainCheck: () => jsonResponse(200, { domains: [{ domain: "login-sparkasse-secure.de", status: "internal" }] }),
			captchaToken: () => "mcaptcha-token-abc123",
			postForm: () => jsonResponse(200, { ticketNumber: "10220447" }),
		});
		const deps: InwxDependencies = {
			openForm: browser.openForm,
			loadRouteContext: routeContext(),
			getArtifact: async () => artifact,
		};

		const preflight = await prepareInwxExternalSubmission({ routeId: 5n, payload }, deps);
		expect(browser.calls.map((call) => call.kind)).toEqual(["request", "evaluate", "captcha"]);
		expect(browser.calls[0]).toEqual({
			kind: "request",
			method: "POST",
			url: "https://www.inwx.com/api/v1/domain/check",
			json: { domains: "login-sparkasse-secure.de", nocheck: false },
		});
		expect(browser.calls[2]).toEqual({
			kind: "captcha",
			captchaKind: "mcaptcha",
			widgetSelector: "#mcaptcha-widget__iframe",
		});

		const success = await submitInwxSubmission({ routeId: 5n, payload }, preflight);
		const post = browser.calls[3]!;
		expect(post.kind).toBe("postForm");
		if (post.kind === "postForm") {
			expect(post.url).toBe("https://www.inwx.com/api/v1/abuse");
			const fieldMap = new Map(post.fields);
			expect(fieldMap.get("domain")).toBe("login-sparkasse-secure.de");
			expect(fieldMap.get("services")).toBe('["domain"]');
			expect(fieldMap.get("urls")).toBe("https://login-sparkasse-secure.de/auth/login");
			expect(fieldMap.get("description")).toBe(stored.report.description);
			expect(fieldMap.get("emailHeader")).toBe("");
			expect(fieldMap.get("whoisInfo")).toBe("");
			expect(fieldMap.get("name")).toBe(INWX_PROVIDER.reporter.name);
			expect(fieldMap.get("email")).toBe(INWX_PROVIDER.reporter.email);
			expect(fieldMap.get("organization")).toBe(INWX_PROVIDER.reporter.name);
			expect(fieldMap.get("categorySlug")).toBe("phishing");
			expect(fieldMap.get("privacy")).toBe("true");
			expect(fieldMap.get("captchaToken")).toBe("mcaptcha-token-abc123");
			expect(fieldMap.get("locale")).toBe("en");
			expect(fieldMap.get("files")).toEqual({
				filename: expect.stringMatching(/\.png$/),
				mimeType: "image/png",
				base64: PNG.toString("base64"),
			});
		}

		await preflight.dispose?.();
		expect(browser.closed()).toBe(1);
		expect(success).toEqual({
			confirmationId: "10220447",
			confirmationText: `INWX accepted the abuse report (ticket IX#10220447, reference ${stored.report.trackingId}).`,
			finalUrl: INWX_PROVIDER.formUrl,
			submittedTargets: ["login-sparkasse-secure.de"],
		});
	});

	test("a subdomain files the registered domain INWX holds, with the host's URL; malware files under categorySlug malware", async () => {
		const payload = storedInwxSubmissionPayload(await readyPayload({
			allegationCategory: "malware",
			target: "cdn.evil-drop.de",
			observedUrls: ["https://cdn.evil-drop.de/setup.exe"],
			legalBrandUrl: null,
		}))!;
		expect(payload.target).toEqual({ host: "cdn.evil-drop.de", domain: "evil-drop.de" });
		expect(payload.report.kind).toBe("malware");
		expect(payload.report.categorySlug).toBe("malware");
		const fields = new Map(inwxSubmissionFields(payload, { token: "tok", file: { filename: "shot.png", mimeType: "image/png", base64: "AA==" } }));
		expect(fields.get("domain")).toBe("evil-drop.de");
		expect(fields.get("urls")).toBe("https://cdn.evil-drop.de/setup.exe");
		expect(fields.get("categorySlug")).toBe("malware");
		expect(fields.get("description")).toContain("cdn.evil-drop.de");
	});

	test("every allegation other than malware files as phishing", () => {
		expect(inwxReportKind("malware")).toBe("malware");
		for (const category of ["phishing", "fraud", undefined]) expect(inwxReportKind(category)).toBe("phishing");
	});

	test("nothing is drafted without a domain target, a fitting screenshot, or the pinned definition", async () => {
		expect(await prepareDraft({ targetType: "ip" })).toEqual({ outcome: "insufficient_evidence", reason: "inwx_requires_a_domain_target" });
		expect(await prepareDraft({ evidenceArtifacts: [] })).toEqual({ outcome: "insufficient_evidence", reason: "inwx_requires_a_screenshot" });
		const oversized = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]);
		expect(await prepareDraft({ evidenceArtifacts: [pngArtifact(78n, oversized)] })).toEqual({ outcome: "insufficient_evidence", reason: "inwx_requires_a_screenshot" });
		expect(await prepareDraft({ version: "2026-12-01.1" })).toEqual({ outcome: "insufficient_evidence", reason: "inwx_provider_definition_pin_mismatch" });
	});

	test("preflight rejects a non-internal domain before mounting mCaptcha, and closes the browser on every preflight failure", async () => {
		const payload = await readyPayload();
		const run = (browser: ReturnType<typeof inwxBrowser>, overrides: Partial<InwxDependencies> = {}) =>
			prepareInwxExternalSubmission({ routeId: 5n, payload }, {
				openForm: browser.openForm,
				loadRouteContext: routeContext(),
				getArtifact: async () => artifact,
				...overrides,
			});

		for (const status of ["used", "free", "external"]) {
			const notInternal = inwxBrowser({
				domainCheck: () => jsonResponse(200, { domains: [{ domain: "login-sparkasse-secure.de", status }] }),
			});
			await expect(run(notInternal)).rejects.toThrow(
				new ProviderSubmissionRejectedError(`INWX does not hold login-sparkasse-secure.de (domain check status "${status}").`),
			);
			expect(notInternal.calls.map((c) => c.kind)).toEqual(["request"]);
			expect(notInternal.closed()).toBe(1);
		}

		const checkHttpError = inwxBrowser({
			domainCheck: () => jsonResponse(503, "Service Unavailable"),
		});
		await expect(run(checkHttpError)).rejects.toThrow("INWX domain check failed with HTTP 503");
		expect(checkHttpError.closed()).toBe(1);

		const captchaFailed = inwxBrowser({
			domainCheck: () => jsonResponse(200, { domains: [{ domain: "login-sparkasse-secure.de", status: "internal" }] }),
			captchaToken: async () => {
				throw new BrowserFormError("captcha", "INWX Abuse Form's mCaptcha: the captcha solver failed (mcaptcha: timeout)");
			},
		});
		await expect(run(captchaFailed)).rejects.toThrow("the captcha solver failed");
		expect(captchaFailed.calls.map((c) => c.kind)).toEqual(["request", "evaluate", "captcha"]);
		expect(captchaFailed.closed()).toBe(1);

		const changedArtifact = inwxBrowser({});
		await expect(run(changedArtifact, { getArtifact: async () => pngArtifact(77n, Buffer.concat([PNG, Buffer.from([2])])) }))
			.rejects.toThrow("no longer matches");
		expect(changedArtifact.opened()).toBe(0);
	});

	test("submit maps each INWX refusal code, rate-limit code, captcha refusal, and missing ticketNumber accurately", async () => {
		const payload = await readyPayload();
		const file = { filename: "website.png", mimeType: "image/png", base64: PNG.toString("base64") };
		const submit = (response: BrowserFormResponse) =>
			submitInwxSubmission({ routeId: 5n, payload }, {
				state: { session: inwxBrowser({ postForm: () => response }).session, token: "mcaptcha-token", file },
			});

		// Known form refusal codes settle as ProviderSubmissionRejectedError.
		for (const [body, expected] of [
			[{ code: "FORM_INVALID", field: "domain" }, "INWX rejected the abuse report (FORM_INVALID, field domain)."],
			[{ code: "REQUEST_TOO_LARGE" }, "INWX rejected the abuse report (REQUEST_TOO_LARGE)."],
			[{ code: "REQUEST_TOO_LONG", field: "description" }, "INWX rejected the abuse report (REQUEST_TOO_LONG, field description)."],
			[{ code: "DOMAIN_NOT_REGISTERED", field: "domain" }, "INWX rejected the abuse report (DOMAIN_NOT_REGISTERED, field domain)."],
			[{ code: "TOO_SHORT", field: "description", min: 50 }, "INWX rejected the abuse report (TOO_SHORT, field description, min 50)."],
			[{ code: "EVIDENCE_REQUIRED", field: "files" }, "INWX rejected the abuse report (EVIDENCE_REQUIRED, field files)."],
			[{ code: "FILE_FORMAT_NOT_ALLOWED", field: "files" }, "INWX rejected the abuse report (FILE_FORMAT_NOT_ALLOWED, field files)."],
			[{ code: "FILE_SIZE_EXCEEDED", field: "files" }, "INWX rejected the abuse report (FILE_SIZE_EXCEEDED, field files)."],
		] as const) {
			await expect(submit(jsonResponse(400, body))).rejects.toThrow(new ProviderSubmissionRejectedError(expected));
		}

		// Rate-limit codes retry later, honoring Retry-After when present.
		const emailLimit = await submit(jsonResponse(429, { code: "RATE_LIMIT_EMAIL" })).catch((error: unknown) => error);
		expect(emailLimit).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(emailLimit).toMatchObject({ retryAfterMs: INWX_PROVIDER.rateLimitRetryAfterMs });

		const categoryLimit = await submit(jsonResponse(429, { code: "RATE_LIMIT_CATEGORY" }, { "retry-after": "120" })).catch((error: unknown) => error);
		expect(categoryLimit).toBeInstanceOf(ProviderSubmissionRetryLaterError);
		expect(categoryLimit).toMatchObject({ retryAfterMs: 120_000 });

		// Rejected captcha token filed nothing: safe retry with a fresh token.
		await expect(submit(jsonResponse(400, { code: "CAPTCHA_INVALID" }))).rejects.toThrow(
			new ProviderSubmissionNotSentError("INWX's captcha check refused our browser, so nothing was filed: CAPTCHA_INVALID"),
		);

		// Missing or empty ticketNumber on HTTP 200 is ambiguous, not confirmed.
		for (const body of [{}, { ticketNumber: "" }, { ticketNumber: null }, "<html>OK</html>"]) {
			await expect(submit(jsonResponse(200, body))).rejects.toThrow("without a ticketNumber");
		}

		// Numeric ticketNumber is accepted and stringified.
		expect((await submit(jsonResponse(200, { ticketNumber: 10220448 }))).confirmationId).toBe("10220448");

		// Unrecognized 5xx is ambiguous.
		await expect(submit(jsonResponse(502, "<html>Bad Gateway</html>"))).rejects.toThrow("HTTP 502");
	});

	test("submit never runs without the preflight's session, token, and evidence file, nor for a malformed draft", async () => {
		const payload = await readyPayload();
		const browser = inwxBrowser({ postForm: () => jsonResponse(200, { ticketNumber: "1" }) });
		const file = { filename: "shot.png", mimeType: "image/png", base64: "AA==" };
		for (const state of [undefined, { token: "tok", file }, { session: browser.session, token: "", file }, { session: browser.session, token: "tok" }]) {
			await expect(submitInwxSubmission({ routeId: 5n, payload }, { state })).rejects.toThrow("prepared browser session");
		}
		expect(browser.calls).toEqual([]);
		await expect(submitInwxSubmission({ routeId: 5n, payload: { ...payload, adapter: "juming_abuse_complaint_v1" } }, { state: { session: browser.session, token: "tok", file } }))
			.rejects.toThrow("malformed");
	});

	test("a stored draft from another definition, mismatched categorySlug, foreign URL, or missing evidence is refused", async () => {
		const payload = await readyPayload();
		const stored = storedInwxSubmissionPayload(payload)!;
		expect(stored).toBeDefined();
		expect(storedInwxSubmissionPayload({ ...payload, definition: { version: "2026-12-01.1", contentHash: "x" } })).toBeUndefined();
		expect(storedInwxSubmissionPayload({ ...payload, report: { ...stored.report, categorySlug: "malware" } })).toBeUndefined();
		expect(storedInwxSubmissionPayload({ ...payload, report: { ...stored.report, urls: ["https://other.example/login"] } })).toBeUndefined();
		expect(storedInwxSubmissionPayload({ ...payload, evidence: undefined })).toBeUndefined();
		expect(buildInwxSubmissionPayload({
			target: "login-sparkasse-secure.de",
			trackingId: stored.report.trackingId,
			observedUrls: ["https://login-sparkasse-secure.de/login"],
			description: "Impersonates Sparkasse.",
			evidence: null,
		})).toBeUndefined();
	});

	test("the preview renders the narrative INWX receives, and inbound mail correlates by [IX#<n>]", () => {
		const preview = inwxProvider.buildReportPreview!({
			target: "login-sparkasse-secure.de",
			observedUrls: ["https://login-sparkasse-secure.de/auth/login"],
			description: "Impersonates Sparkasse.",
			allegationCategory: "phishing",
		});
		expect(preview).toContain("A suspected phishing domain report is being submitted to INWX for login-sparkasse-secure.de.");

		expect(inwxProvider.inboundMail!.senderDomains).toEqual(["inwx.com"]);
		expect(inwxConfirmationIds("Wichtiger Hinweis: Diese E-Mail-Adresse wird nicht mehr verwendet [IX#10220447]")).toEqual(["10220447"]);
		expect(inwxConfirmationIds("Re: [IX#10220447] Abuse report [ix#10220447] and [IX#999999]")).toEqual(["10220447", "999999"]);
		expect(inwxConfirmationIds("No ticket number here")).toEqual([]);
	});

	test("mountInwxCaptchaWidget mounts the mCaptcha iframe + hidden token input and populates it only from captcha.inwx.com", () => {
		const elements = new Map<string, Record<string, unknown>>();
		const listeners = new Map<string, Set<(event: MessageEvent) => void>>();
		const makeElement = (tag: string) => {
			const attributes = new Map<string, string>();
			const children: unknown[] = [];
			const el: Record<string, unknown> = {
				tagName: tag.toUpperCase(),
				style: {},
				value: "",
				setAttribute: (name: string, val: string) => { attributes.set(name, val); },
				getAttribute: (name: string) => attributes.get(name) ?? null,
				appendChild: (child: Record<string, unknown>) => {
					children.push(child);
					if (typeof child.id === "string" && child.id) elements.set(child.id, child);
					return child;
				},
				remove: () => {
					if (typeof el.id === "string") elements.delete(el.id);
				},
				children,
			};
			return el;
		};
		const body = makeElement("body");
		const fakeDocument = {
			body,
			documentElement: body,
			createElement: makeElement,
			getElementById: (id: string) => elements.get(id) ?? null,
		};
		const fakeWindow: Record<string, unknown> = {
			addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)!.add(fn);
			},
			removeEventListener: (type: string, fn: (event: MessageEvent) => void) => {
				listeners.get(type)?.delete(fn);
			},
		};
		const globals = globalThis as Record<string, unknown>;
		const saved = { window: globals.window, document: globals.document };
		Object.assign(globals, { window: fakeWindow, document: fakeDocument });
		try {
			mountInwxCaptchaWidget({
				containerId: INWX_PROVIDER.captcha.containerId,
				inputId: INWX_PROVIDER.captcha.inputId,
				inputName: INWX_PROVIDER.captcha.inputName,
				iframeId: INWX_PROVIDER.captcha.iframeId,
				widgetUrl: INWX_PROVIDER.captcha.widgetUrl,
				origin: INWX_PROVIDER.captcha.origin,
			});
			const input = elements.get("mcaptcha__token") as { value: string; name: string; hidden: boolean; getAttribute(k: string): string | null };
			const iframe = elements.get("mcaptcha-widget__iframe") as { src: string; getAttribute(k: string): string | null };
			expect(input).toBeDefined();
			expect(input.name).toBe("mcaptcha__token");
			expect(input.hidden).toBe(true);
			expect(iframe.src).toBe(INWX_PROVIDER.captcha.widgetUrl);
			expect(iframe.getAttribute("sandbox")).toBe("allow-same-origin allow-scripts allow-popups");

			const dispatch = (origin: string, data: unknown) => {
				for (const fn of listeners.get("message") ?? []) fn({ origin, data } as MessageEvent);
			};
			// Messages from another origin are ignored.
			dispatch("https://evil.example", { token: "spoofed" });
			expect(input.value).toBe("");
			// Message from captcha.inwx.com sets the token.
			dispatch("https://captcha.inwx.com", { token: "valid-pow-token" });
			expect(input.value).toBe("valid-pow-token");
			expect(input.getAttribute("value")).toBe("valid-pow-token");
		} finally {
			Object.assign(globals, saved);
		}
	});
});
