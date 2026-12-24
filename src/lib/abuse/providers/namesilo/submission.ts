import { abuseEmailCaseUrl } from "../../mail/draft";
import { browserUserAgent } from "../../../network/service_identity";
import { asRecord, parseJsonRecord } from "../../../util/values";
import type { ProviderFormFacts } from "../../portal/form_facts";
import { deriveProviderFormFacts } from "../../portal/form_facts";
import type { BrowserFormDependencies, BrowserFormField, BrowserFormRequestSession, BrowserFormScripting, BrowserFormSession } from "../kit/browser_form";
import { captchaTokenFromPage } from "../kit/captcha";
import { createDraft, reportAccessOf, type RouteDeps, type VerifiedOf } from "../kit/draft";
import { evidenceReferenceOf, evidenceFileOf, type EvidenceDependencies } from "../kit/evidence";
import { loadRefusedScriptsProbe } from "../kit/refused_scripts";
import { formOpener, withPreflight } from "../kit/session";
import { snippet } from "../../../util/text";
import { providerEvidenceImageBytesMatch } from "../kit/evidence";
import {
	ProviderSubmissionNeedsHumanError,
	ProviderSubmissionRejectedError,
	type ProviderSubmissionContext,
	type ProviderSubmissionPreflight,
	type ProviderSubmissionSuccess,
} from "../submission_contracts";
import { NAMESILO_FORM_SELECTOR, NAMESILO_PROVIDER } from "./definition";
import {
	buildNameSiloSubmissionPayload,
	NAMESILO_EVIDENCE_CONTRACT,
	storedNameSiloSubmissionPayload,
	type NameSiloSubmissionPayload,
} from "./payload";
import { fetchAs, type FetchLike } from "../../../http/fetch";

type NameSiloSession = {
	csrfToken: string;
	cookieHeader?: string;
	/** When NameSilo stops honouring the CSRF token, in Unix seconds. */
	expiresAt: number;
};

export type NameSiloBrowserSession = BrowserFormSession & BrowserFormRequestSession & BrowserFormScripting;

/** A session that would expire this soon is not used: the filing request still has the marker and its own round trip ahead. */
const SESSION_MARGIN_MS = 30_000;

/** What the one filing request needs, kept in memory from before the marker: the verified draft with its screenshot's bytes, the session and the solved captcha. */
type NameSiloPreflightState = {
	csrfToken: string;
	expiresAt: number;
	captchaToken: string;
	payload: NameSiloSubmissionPayload;
	evidenceBytes: Buffer;
	/** Browser session carrying Cloudflare clearance and CSRF cookies; when absent, `cookieHeader` is sent over direct HTTP. */
	browser?: NameSiloBrowserSession;
	cookieHeader?: string;
};

type NameSiloResult = {
	result: "success" | "error";
	message?: string | null;
	code?: number | string;
};

type NameSiloFactsExtractor = (input: {
	target: string;
	analysis: string;
	legalBrandUrl?: string;
}) => Promise<ProviderFormFacts>;

type NameSiloPreparationDependencies = RouteDeps & {
	deriveFacts?: NameSiloFactsExtractor;
};

export type NameSiloPreflightDependencies = {
	/** Open NameSilo's form page in a browser; keeps Cloudflare clearance and CSRF cookies through the POST. */
	openForm?: (signal?: AbortSignal) => Promise<NameSiloBrowserSession>;
	fetch?: FetchLike;
	/** The form's reCAPTCHA token; used when tests drive the HTTP path without a browser session. */
	captchaSolver?: (signal?: AbortSignal) => Promise<string>;
	now?: () => number;
};

export function nameSiloFormOpener(dependencies: BrowserFormDependencies = {}) {
	return formOpener(NAMESILO_PROVIDER, "namesilo-report", {
		url: NAMESILO_PROVIDER.reportPageUrl,
		formSelector: NAMESILO_FORM_SELECTOR,
	}, dependencies);
}

export type NameSiloSubmissionDependencies = RouteDeps & {
	fetch?: FetchLike;
	now?: () => number;
	getArtifact?: EvidenceDependencies["getArtifact"];
};

function cookieHeader(headers: Headers): string | undefined {
	const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
	if (typeof getSetCookie !== "function") return undefined;
	const cookies = new Map<string, string>();
	for (const header of getSetCookie.call(headers)) {
		const pair = header.slice(0, header.indexOf(";") === -1 ? undefined : header.indexOf(";")).trim();
		const separator = pair.indexOf("=");
		if (separator <= 0) continue;
		const name = pair.slice(0, separator);
		const value = pair.slice(separator + 1);
		if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\x00-\x20\x7f;,]/.test(value)) continue;
		cookies.set(name, `${name}=${value}`);
	}
	if (!cookies.has("PHPSESSID") || !cookies.has("_csrf-sec2")) return undefined;
	return [...cookies.values()].join("; ");
}

/** Validate the CSRF token payload returned by `/public/api/token`. */
function parseNameSiloTokenBody(status: number, body: string, now: () => number): { csrfToken: string; expiresAt: number } {
	if (status < 200 || status >= 300) throw new Error(`NameSilo CSRF session failed with HTTP ${status}: ${snippet(body, 500)}`);
	const json = parseJsonRecord(body);
	const data = json && asRecord(json.data);
	const csrfToken = data?.xsrfToken;
	const expirationTime = data?.expirationTime;
	if (json?.result !== "success"
		|| typeof csrfToken !== "string" || csrfToken.length === 0 || csrfToken.length > 2_048 || /[\r\n\0]/.test(csrfToken)
		|| typeof expirationTime !== "number" || !Number.isSafeInteger(expirationTime) || expirationTime <= Math.floor(now() / 1_000)) {
		throw new Error("NameSilo CSRF session returned malformed or expired token data.");
	}
	return { csrfToken, expiresAt: expirationTime };
}

/** Validate the token response together with the cookies bound to that token. */
export async function parseNameSiloSessionResponse(
	response: Pick<Response, "headers" | "ok" | "status" | "text">,
	now: () => number = Date.now,
): Promise<NameSiloSession & { cookieHeader: string }> {
	const body = await response.text();
	const token = parseNameSiloTokenBody(response.ok ? response.status : (response.status >= 200 && response.status < 300 ? 500 : response.status), body, now);
	const cookies = cookieHeader(response.headers);
	if (!cookies) throw new Error("NameSilo CSRF session did not return the required cookies.");
	return { ...token, cookieHeader: cookies };
}

async function fetchNameSiloSession(
	fetcher: FetchLike | undefined,
	signal: AbortSignal | undefined,
	now: () => number,
): Promise<NameSiloSession> {
	const response = await fetchAs(browserUserAgent, fetcher)(NAMESILO_PROVIDER.tokenUrl, {
		method: "GET",
		redirect: "error",
		headers: { accept: "application/json" },
		...(signal ? { signal } : {}),
	});
	return parseNameSiloSessionResponse(response, now);
}

/** The preflight's state, when it is whole and its CSRF session still has `SESSION_MARGIN_MS` to live. */
function storedPreflightState(preflight: ProviderSubmissionPreflight, now: () => number): NameSiloPreflightState | undefined {
	const state = preflight && asRecord(preflight.state);
	const hasBrowser = Boolean(state?.browser && typeof (state.browser as NameSiloBrowserSession).postForm === "function");
	const hasCookies = typeof state?.cookieHeader === "string" && state.cookieHeader.length > 0 && state.cookieHeader.length <= 8_192 && !/[\r\n\0]/.test(state.cookieHeader);
	if (!state
		|| typeof state.expiresAt !== "number" || state.expiresAt * 1_000 - now() < SESSION_MARGIN_MS
		|| typeof state.csrfToken !== "string" || state.csrfToken.length === 0 || state.csrfToken.length > 2_048 || /[\r\n\0]/.test(state.csrfToken)
		|| (!hasBrowser && !hasCookies)
		|| typeof state.captchaToken !== "string" || state.captchaToken.length === 0 || state.captchaToken.length > 32_768 || /[\r\n\0]/.test(state.captchaToken)
		|| !asRecord(state.payload) || !Buffer.isBuffer(state.evidenceBytes)) {
		return undefined;
	}
	return state as NameSiloPreflightState;
}

/**
 * Rewrite HTML/XSS angle brackets, JS code-block/call syntax, and shell
 * command-chaining operators in the free-text report so Cloudflare's Managed
 * WAF in front of NameSilo does not mistake quoted malware commands, snippets,
 * or markup for an attack payload (production cases 375628583143477248,
 * 388627833057972461, and issue #40). Ordinary prose and URLs stay intact.
 */
export function nameSiloReportText(text: string): string {
	return text
		.replace(/&lt;|</gi, "＜")
		.replace(/&gt;|>/gi, "＞")
		.replace(/\{/g, "｛")
		.replace(/\}/g, "｝")
		.replace(/\$\(/g, "$[(]")
		.replace(/([A-Za-z_$][\w$]*|\))\(/g, "$1（")
		.replace(/\s*\|\|\s*/g, " [or] ")
		.replace(/\s*&&\s*/g, " [and] ")
		.replace(/\s*\|\s*/g, " [pipe] ")
		.replace(/`/g, "'")
		.replace(/\s*;\s*(?=(?:curl|wget|bash|sh|zsh|python\d*|perl|php|nc|powershell|pwsh|cmd|echo|base64|chmod|rm|osascript|eval|exec)\b)/gi, " [then] ");
}

/** Validate the screenshot and reCAPTCHA token shared by both multipart builders. */
function assertNameSiloSubmissionInputs(params: {
	payload: NameSiloSubmissionPayload;
	evidenceBytes: Buffer;
	captchaToken: string;
}): void {
	if (!providerEvidenceImageBytesMatch(params.payload.evidence, params.evidenceBytes, NAMESILO_EVIDENCE_CONTRACT)) {
		throw new Error("NameSilo phishing reporting requires an intact supported evidence image.");
	}
	if (!params.captchaToken.trim() || params.captchaToken.length > 32_768 || /[\r\n\0]/.test(params.captchaToken)) {
		throw new Error("NameSilo phishing reporting requires a valid reCAPTCHA token.");
	}
}

/** Build the exact multipart fields for posting from inside NameSilo's browser page. */
function buildNameSiloFormFields(params: {
	payload: NameSiloSubmissionPayload;
	evidenceBytes: Buffer;
	captchaToken: string;
}): BrowserFormField[] {
	assertNameSiloSubmissionInputs(params);
	return [
		["email", NAMESILO_PROVIDER.reporter.email],
		["realWebsite", params.payload.report.realWebsite],
		["phishingWebsite", nameSiloPhishingWebsite(params.payload.target.observedUrl)],
		["report", nameSiloReportText(params.payload.report.explanation)],
		["g-recaptcha-response", params.captchaToken],
		["file", { filename: params.payload.evidence.filename, mimeType: params.payload.evidence.mimeType, base64: params.evidenceBytes.toString("base64") }],
	];
}

/**
 * The form's `phishingWebsite`: the observed URL with every dot after its host
 * percent-encoded. NameSilo answers "Incorrect phishing domain" to a URL with
 * a dot anywhere after the host (`/index.php`, `/a.b/c`, `?x=a.php`), whatever
 * the domain, and takes the same URL with `%2E` (probed 2026-12-06 after
 * production case 387677458209443842). `%2E` is the same URL: a
 * percent-encoded unreserved character is equivalent to the character
 * (RFC 3986 §2.3), so the link opens the reported page.
 */
export function nameSiloPhishingWebsite(observedUrl: string): string {
	const url = new URL(observedUrl);
	return url.origin + `${url.pathname}${url.search}${url.hash}`.replaceAll(".", "%2E");
}

/** Build the exact multipart body only after evidence and ephemeral state validate. */
export function buildNameSiloHttpPayload(params: {
	payload: NameSiloSubmissionPayload;
	evidenceBytes: Buffer;
	captchaToken: string;
}): FormData {
	assertNameSiloSubmissionInputs(params);
	const bytes = params.evidenceBytes.buffer.slice(
		params.evidenceBytes.byteOffset,
		params.evidenceBytes.byteOffset + params.evidenceBytes.byteLength,
	) as ArrayBuffer;
	const form = new FormData();
	form.set("email", NAMESILO_PROVIDER.reporter.email);
	form.set("realWebsite", params.payload.report.realWebsite);
	form.set("phishingWebsite", nameSiloPhishingWebsite(params.payload.target.observedUrl));
	form.set("report", nameSiloReportText(params.payload.report.explanation));
	form.set("g-recaptcha-response", params.captchaToken);
	form.set("file", new Blob([bytes], { type: params.payload.evidence.mimeType }), params.payload.evidence.filename);
	return form;
}

/** Distinguish explicit NameSilo rejections from ambiguous transport results. */
export async function parseNameSiloSubmissionResponse(
	response: Pick<Response, "ok" | "status" | "text"> & { headers?: Pick<Headers, "get"> },
): Promise<NameSiloResult> {
	const body = await response.text();
	// Cloudflare's firewall in front of NameSilo answered the request itself: it
	// never reached NameSilo, so nothing was filed (a shell chain piped into an
	// interpreter plus an upload trips its rule, production case 375628583143477248).
	if (response.status === 403 && response.headers?.get("cf-mitigated") === "challenge") {
		throw new ProviderSubmissionRejectedError("NameSilo's Cloudflare firewall blocked the report before it reached NameSilo (cf-mitigated: challenge); nothing was filed.");
	}
	const json = parseJsonRecord(body);
	const result = json?.result;
	const message = json?.message;
	const code = json?.code;
	const parsed = (result === "success" || result === "error")
		&& (message === undefined || message === null || typeof message === "string")
		&& (code === undefined || typeof code === "string" || typeof code === "number")
		? { result, ...(message === undefined ? {} : { message }), ...(code === undefined ? {} : { code }) } as NameSiloResult
		: undefined;
	if (!response.ok) {
		if (parsed?.result === "error") {
			throw new ProviderSubmissionRejectedError(`NameSilo phishing report rejected: ${snippet(parsed.message ?? "", 500) || "The provider rejected the report."}`);
		}
		throw new Error(`NameSilo phishing report submission failed with HTTP ${response.status}: ${snippet(body, 500)}`);
	}
	if (!parsed) throw new Error("NameSilo phishing report submission returned malformed JSON.");
	if (parsed.result === "error") {
		throw new ProviderSubmissionRejectedError(`NameSilo phishing report rejected: ${snippet(parsed.message ?? "", 500) || "The provider rejected the report."}`);
	}
	return parsed;
}

async function defaultNameSiloFacts(input: {
	target: string;
	analysis: string;
	legalBrandUrl?: string;
}): Promise<ProviderFormFacts> {
	// An operator-supplied brand URL is already the authoritative input. Avoid
	// an unnecessary model call when only that required form field is needed.
	return input.legalBrandUrl
		? deriveProviderFormFacts(input, async () => undefined)
		: deriveProviderFormFacts(input);
}

/**
 * The form's required "real website" field. A phishing report names the
 * impersonated brand's site. A malware site impersonates nothing (its app may
 * be invented), so the field carries the case page that holds the evidence;
 * NameSilo's form is its only abuse channel (abuse@ answers with its link).
 */
async function nameSiloRealWebsite(
	report: { allegationCategory: string; description: string; legalBrandUrl: string | null; submissionId: bigint | null },
	target: string,
	dependencies: NameSiloPreparationDependencies,
): Promise<string | undefined> {
	if (report.allegationCategory === "malware") return report.legalBrandUrl ?? abuseEmailCaseUrl(report.submissionId);
	const facts = await (dependencies.deriveFacts ?? defaultNameSiloFacts)({
		target,
		analysis: report.description,
		...(report.legalBrandUrl ? { legalBrandUrl: report.legalBrandUrl } : {}),
	});
	return facts.brandOfficialWebsite;
}

export const nameSiloDraft = createDraft({
	definition: NAMESILO_PROVIDER,
	reasonPrefix: "namesilo",
	targetTypes: ["domain"],
	targetReason: "namesilo_requires_a_domain_target",
	read: storedNameSiloSubmissionPayload,
	// What the stored draft holds (its URL, its brand site, its screenshot) is not reselected.
	input: async ({ report, target, evidenceArtifacts, accessSteps }, stored: NameSiloSubmissionPayload | undefined, dependencies: NameSiloPreparationDependencies) => {
		const observedUrl = stored?.target.observedUrl ?? target.observedUrls[0];
		const evidence = evidenceReferenceOf(NAMESILO_EVIDENCE_CONTRACT, evidenceArtifacts, stored);
		// Nothing is derived until the draft has its URL and screenshot.
		const realWebsite = stored ? stored.report.realWebsite : observedUrl && evidence ? await nameSiloRealWebsite(report, target.normalizedTarget, dependencies) : undefined;
		return { target: target.normalizedTarget, observedUrl: observedUrl ?? "", description: report.description, allegationCategory: report.allegationCategory, realWebsite: realWebsite ?? "", evidence, ...reportAccessOf({ report, accessSteps }) };
	},
	admit: ({ target }, input) => !input.observedUrl ? "namesilo_requires_an_observed_url"
		: !input.evidence ? "namesilo_requires_a_valid_supported_evidence_image"
		: !input.realWebsite ? "namesilo_requires_a_verified_brand_website"
		: undefined,
	build: buildNameSiloSubmissionPayload,
	targetOf: (payload) => payload.target.host,
});

/**
 * Before the marker: open NameSilo's form page in a Fabric browser so its
 * Cloudflare clearance and session cookies carry all the way through the
 * CSRF token read and the multipart POST (plain HTTP POSTs without browser
 * clearance can draw `403 cf-mitigated: challenge`, issue #40). The CSRF
 * session is taken after the captcha so neither has aged past `SESSION_MARGIN_MS`.
 * Scripts the page was refused are loaded again first (`loadRefusedScriptsProbe`).
 */
export async function prepareNameSiloExternalSubmission(
	context: ProviderSubmissionContext,
	{ payload, data }: VerifiedOf<typeof nameSiloDraft>,
	dependencies: NameSiloPreflightDependencies & NameSiloSubmissionDependencies = {},
): Promise<ProviderSubmissionPreflight> {
	const { bytes } = await evidenceFileOf(NAMESILO_EVIDENCE_CONTRACT, "NameSilo", payload.evidence, data, dependencies);
	const now = dependencies.now ?? Date.now;
	if (!dependencies.openForm && (dependencies.fetch || dependencies.captchaSolver)) {
		const captchaToken = await (dependencies.captchaSolver ?? solveNameSiloCaptcha)(context.signal);
		const session = await fetchNameSiloSession(dependencies.fetch, context.signal, now);
		const state: NameSiloPreflightState = { ...session, captchaToken, payload, evidenceBytes: bytes };
		if (!storedPreflightState({ state }, now)) throw new Error("NameSilo preflight returned invalid ephemeral state or a CSRF session about to expire.");
		return { state };
	}
	const openForm = dependencies.openForm ?? nameSiloFormOpener();
	return withPreflight(() => openForm(context.signal), async (browser): Promise<NameSiloPreflightState> => {
		// The page's own scripts put the captcha in; Cloudflare refuses them on the first load.
		const { refused, remaining } = await browser.evaluate(loadRefusedScriptsProbe, { pauseMs: 2_500, attempts: 3, scriptTimeoutMs: 10_000 });
		if (remaining > 0) throw new Error(`NameSilo's form page is not usable: its server refused ${remaining} of the page's scripts (${refused} at first).`);
		const captchaToken = await browser.waitForCaptchaToken(NAMESILO_PROVIDER.captcha.kind);
		const answer = await browser.request({ method: "GET", url: NAMESILO_PROVIDER.tokenUrl, headers: { accept: "application/json" } });
		const token = parseNameSiloTokenBody(answer.status, answer.text, now);
		const state: NameSiloPreflightState = { ...token, browser, captchaToken, payload, evidenceBytes: bytes };
		if (!storedPreflightState({ state }, now)) throw new Error("NameSilo preflight returned invalid ephemeral state or a CSRF session about to expire.");
		return state;
	});
}

/** The reCAPTCHA v2 token of NameSilo's public form, passed by the solver of a Fabric browser on that page. */
const solveNameSiloCaptcha = (signal?: AbortSignal) => captchaTokenFromPage({
	provider: NAMESILO_PROVIDER.displayName,
	operation: "namesilo-report",
	url: NAMESILO_PROVIDER.reportPageUrl,
	formSelector: NAMESILO_FORM_SELECTOR,
	kind: NAMESILO_PROVIDER.captcha.kind,
}, signal);

/** The one provider POST, from the preflight's verified draft and session. */
export async function submitNameSiloSubmission(
	context: ProviderSubmissionContext,
	preflight: ProviderSubmissionPreflight,
	dependencies: Pick<NameSiloSubmissionDependencies, "fetch" | "now"> = {},
): Promise<ProviderSubmissionSuccess> {
	const ephemeral = storedPreflightState(preflight, dependencies.now ?? Date.now);
	// Nothing has been sent: a person (or the next run) can take it from here.
	if (!ephemeral) throw new ProviderSubmissionNeedsHumanError("NameSilo submission requires prepared CSRF and CAPTCHA state with a CSRF session that has not expired; nothing was sent.");
	const { payload } = ephemeral;
	if (ephemeral.browser) {
		const fields = buildNameSiloFormFields({ payload, evidenceBytes: ephemeral.evidenceBytes, captchaToken: ephemeral.captchaToken });
		const answer = await ephemeral.browser.postForm(NAMESILO_PROVIDER.submissionUrl, fields, 60_000, {
			accept: "application/json",
			"x-csrf-token": ephemeral.csrfToken,
		});
		await parseNameSiloSubmissionResponse({
			ok: answer.status >= 200 && answer.status < 300,
			status: answer.status,
			text: async () => answer.text,
			headers: { get: (name) => answer.headers?.[name.toLowerCase()] ?? null },
		});
	} else {
		const form = buildNameSiloHttpPayload({ payload, evidenceBytes: ephemeral.evidenceBytes, captchaToken: ephemeral.captchaToken });
		const response = await fetchAs(browserUserAgent, dependencies.fetch)(NAMESILO_PROVIDER.submissionUrl, {
			method: "POST",
			redirect: "error",
			headers: {
				accept: "application/json",
				cookie: ephemeral.cookieHeader!,
				origin: new URL(NAMESILO_PROVIDER.reportPageUrl).origin,
				referer: NAMESILO_PROVIDER.reportPageUrl,
				"x-csrf-token": ephemeral.csrfToken,
			},
			body: form,
			...(context.signal ? { signal: context.signal } : {}),
		});
		await parseNameSiloSubmissionResponse(response);
	}
	return {
		confirmationText: "NameSilo accepted the phishing report.",
		finalUrl: NAMESILO_PROVIDER.reportPageUrl,
		submittedTargets: [payload.target.host],
	};
}
