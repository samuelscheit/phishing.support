import { randomBytes } from "node:crypto";

import { asRecord } from "../../../util/values";
import { snippet } from "../../../util/text";
import { ProviderSubmissionNeedsHumanError, ProviderSubmissionRejectedError } from "../submission_contracts";
import { BrowserFormError, type BrowserFormFile, type BrowserFormRequestSession, type BrowserFormScripting } from "./browser_form";
import { captchaRefusal, recaptchaTokenProbe } from "./captcha";

/**
 * CleanDNS's hosted abuse form, `abuse.cleandns.space/<client>`: registrars
 * such as Name.com embed it in an iframe instead of a form of their own. Its
 * React bundle (index-CZ3IKBgy.js, read 2026-12-06) files a report as JSON
 * calls to CleanDNS's API under an anonymous session's cookie: the
 * screenshots go to signed storage URLs first, then
 * `abuseForm_createClientAbuseReport` carries the report with an invisible
 * reCAPTCHA Enterprise token. Bodies are MongoDB Extended JSON: an ObjectId
 * as `{"$oid": …}`, a date as `{"$date": ISO}`.
 *
 * This is the bundle's contract, for a provider definition to pin.
 */
export function cleanDnsForm<const Client extends string>(client: Client, name: string) {
	return {
		/** The client code of the form's path and of the report. */
		client,
		/** The client's name in CleanDNS's configuration, sent with the report. */
		name,
		origin: "https://abuse.cleandns.space",
		api: "https://dal-api.cleandns.space",
		/** Renders once the client's configuration loaded: the type's first step, the reporter's address. */
		formSelector: "input[name=email]",
		evidenceBucket: "abuse-snapshots",
		recaptcha: { siteKey: "6Lcl2cAbAAAAAKwwFmX9syDSQmvtWVYdnNTzVjuF", action: "submit_report" },
		/** The bundle sends the reporter's address as this echo sees it, "0.0.0.0" when it fails. */
		ipEchoUrl: "https://api.ipify.org",
		reportVersion: 2,
		/** The bundle's types this kit files: a phishing report must name the imitated brand (`details.target`). */
		types: {
			phishing: { class: "Content", type: "Phishing" },
			malware: { class: "Content", type: "Malware" },
		},
		timeoutMs: 60_000,
		/** Patience for the page's reCAPTCHA Enterprise script. */
		recaptchaTimeoutMs: 30_000,
	} as const;
}

export type CleanDnsForm = ReturnType<typeof cleanDnsForm>;
export type CleanDnsType = keyof CleanDnsForm["types"];
export const CLEANDNS_TYPES = ["phishing", "malware"] as const satisfies readonly CleanDnsType[];

/** The page of one report type: the bundle's route `/<client>/<type>`, whose URL the report names as its source. */
export const cleanDnsFormUrl = (form: CleanDnsForm, type: CleanDnsType) => `${form.origin}/${form.client}/${type}`;

/** The type a report files as: malware as malware, every other allegation as phishing. */
export const cleanDnsTypeOf = (allegationCategory: string | undefined): CleanDnsType => allegationCategory === "malware" ? "malware" : "phishing";

/** The browser on the client's form page: requests with its cookies and scripts in its world. */
export type CleanDnsSession = BrowserFormRequestSession & BrowserFormScripting & { close(): Promise<void> };

/** The report: what a provider's draft decides. */
export type CleanDnsReport = {
	type: CleanDnsType;
	/** The offending URL and its host's registrable domain. */
	actor: { url: string; host: string; domain: string };
	/** When the abuse was found (ISO). */
	foundAt: string;
	description: string;
	/** The imitated brand; a phishing report needs one. */
	brand: string | null;
	reporter: { name: string; email: string };
};

/** What the preflight leaves for the one irreversible call. */
export type CleanDnsFiling = {
	/** The report's ObjectId, chosen by the client as the bundle does: the report ID CleanDNS's status page takes. */
	reportId: string;
	/** The anonymous session's user, the report's `realmId`. */
	realmId: string;
	/** The uploaded screenshots' public URLs. */
	evidence: string[];
	ip: string;
	captcha: string;
};

/** A MongoDB ObjectId as `new ObjectId()` makes it: 4 bytes of seconds, then 8 random bytes. */
export function cleanDnsReportId(now: number, random: Uint8Array = randomBytes(8)): string {
	if (random.length !== 8) throw new Error("A CleanDNS report ID takes 8 random bytes.");
	return `${Math.floor(now / 1000).toString(16).padStart(8, "0")}${Buffer.from(random).toString("hex")}`;
}

const REPORT_ID = /^[a-f0-9]{24}$/;

/** CleanDNS report IDs a mail quotes. */
export function cleanDnsReportIdsIn(text: string): string[] {
	return [...new Set([...text.matchAll(/\b[a-f0-9]{24}\b/gi)].map((match) => match[0].toLowerCase()))];
}

const ejsonDate = (iso: string) => ({ $date: new Date(iso).toISOString() });

async function call(session: CleanDnsSession, form: CleanDnsForm, name: string, body: unknown): Promise<unknown> {
	const answer = await session.request({ method: "POST", url: `${form.api}/dal/functions/${name}`, json: body, timeoutMs: form.timeoutMs });
	if (answer.status < 200 || answer.status >= 300) throw new Error(`CleanDNS's ${name} answered HTTP ${answer.status}: ${snippet(answer.text)}`);
	return answer.json;
}

/** A fresh anonymous session (its cookie is the browser's from now on) and its user id. */
export async function anonymousRealmId(session: CleanDnsSession, form: CleanDnsForm): Promise<string> {
	const answer = await session.request({ method: "POST", url: `${form.api}/session/create`, headers: { authorization: "Anonymous" }, timeoutMs: form.timeoutMs });
	const identity = asRecord(asRecord(answer.json)?.identity);
	const id: unknown = Array.isArray(identity?.stitch_id) ? identity.stitch_id[0] : identity?.stitch_id;
	if (answer.status !== 200 || typeof id !== "string" || !/^anonymous-[A-Za-z0-9]{8,64}$/.test(id)) {
		throw new Error(`CleanDNS gave no anonymous session (HTTP ${answer.status}): ${snippet(answer.text)}`);
	}
	return id;
}

/** Upload one screenshot as the bundle does, under `evidence/<host>-<report id>-<index>.<extension>`; its public URL. */
export async function uploadEvidence(session: CleanDnsSession, form: CleanDnsForm, upload: { host: string; reportId: string; index: number; file: BrowserFormFile }): Promise<string> {
	const extension = upload.file.filename.replace(/.*\./, "");
	const key = `evidence/${upload.host}-${upload.reportId}-${upload.index}.${extension}`;
	const signed = await call(session, form, "abuseForm_getSignedUrl", { key, bucket: form.evidenceBucket });
	if (typeof signed !== "string" || !signed.startsWith(`https://${form.evidenceBucket}.storage.googleapis.com/${key}?`)) {
		throw new Error(`CleanDNS signed no upload URL for ${key}: ${snippet(JSON.stringify(signed) ?? "")}`);
	}
	const put = await session.request({ method: "PUT", url: signed, binary: { base64: upload.file.base64, mimeType: upload.file.mimeType }, credentials: "omit", timeoutMs: form.timeoutMs });
	if (put.status !== 200) throw new Error(`The screenshot upload to CleanDNS's storage answered HTTP ${put.status}: ${snippet(put.text)}`);
	return `https://storage.googleapis.com/${form.evidenceBucket}/${key}`;
}

const IP = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]{2,39})$/i;

/** The browser's public address as the bundle reads it; like the bundle, "0.0.0.0" when the echo fails. */
export async function reporterIp(session: CleanDnsSession, form: CleanDnsForm): Promise<string> {
	const answer = await session.request({ method: "GET", url: form.ipEchoUrl, credentials: "omit", timeoutMs: form.timeoutMs }).catch((error: unknown) => {
		if (error instanceof BrowserFormError) return undefined;
		throw error;
	});
	const ip = answer?.status === 200 ? answer.text.trim() : "";
	return IP.test(ip) ? ip : "0.0.0.0";
}

/**
 * Everything before the report, none of which files anything: a fresh
 * anonymous session, the report's ID, the screenshot's upload, the address
 * and, last (it lives two minutes), the reCAPTCHA Enterprise token.
 */
export async function prepareCleanDnsFiling(session: CleanDnsSession, form: CleanDnsForm, input: { host: string; file: BrowserFormFile; now: number }): Promise<CleanDnsFiling> {
	const realmId = await anonymousRealmId(session, form);
	const reportId = cleanDnsReportId(input.now);
	const evidence = [await uploadEvidence(session, form, { host: input.host, reportId, index: 0, file: input.file })];
	const ip = await reporterIp(session, form);
	const captcha = await session.evaluate(recaptchaTokenProbe, { ...form.recaptcha, timeoutMs: form.recaptchaTimeoutMs, enterprise: true });
	return { reportId, realmId, evidence, ip, captcha };
}

/** The `reportData` of `abuseForm_createClientAbuseReport`, field for field as the bundle builds it. */
export function cleanDnsReportData(form: CleanDnsForm, report: CleanDnsReport, filing: CleanDnsFiling, now: number): Record<string, unknown> {
	const type = form.types[report.type];
	return {
		_id: { $oid: filing.reportId },
		ts: { $date: new Date(now).toISOString() },
		realmId: filing.realmId,
		token: "n/a",
		client: { code: form.client, name: form.name },
		abuse: {
			ongoing: true,
			class: type.class,
			type: type.type,
			date: ejsonDate(report.foundAt),
			description: report.description,
			...(report.brand ? { target: report.brand } : {}),
		},
		reporter: { email: report.reporter.email.trim().toLowerCase(), name: report.reporter.name.trim(), phone: "", ip: filing.ip },
		actors: [{ domain: report.actor.domain, url: report.actor.url, tld: report.actor.domain.replace(/^[^.]+\./, "") }],
		version: form.reportVersion,
		source: cleanDnsFormUrl(form, report.type),
		submit: true,
		evidence: filing.evidence,
		autoEscalate: false,
		success: false,
		captcha: filing.captcha,
	};
}

/** Answers that name the bot check as the reason: nothing was filed, and another browser may pass. */
const BOT_VERDICT = /captcha|robot|\bbot\b|verif/i;

/**
 * The one irreversible call. `{okay: true}` is the filed report, under the
 * ID the client chose; `{okay: false, error}` is the bundle's refusal it
 * shows the reporter, so nothing was filed. Anything else may have filed it.
 */
export async function fileCleanDnsReport(session: CleanDnsSession, form: CleanDnsForm, provider: string, report: CleanDnsReport, filing: CleanDnsFiling, now: number): Promise<{ reportId: string }> {
	if (!REPORT_ID.test(filing.reportId)) throw new Error(`${provider}: the CleanDNS report ID ${filing.reportId} is malformed.`);
	const answer = await session.request({
		method: "POST",
		url: `${form.api}/dal/functions/abuseForm_createClientAbuseReport`,
		json: { reportData: cleanDnsReportData(form, report, filing, now) },
		timeoutMs: form.timeoutMs,
	});
	const body = asRecord(answer.json);
	const ok = answer.status >= 200 && answer.status < 300;
	if (ok && body?.okay === true) return { reportId: filing.reportId };
	const error = typeof body?.error === "string" ? snippet(body.error) : "";
	if (ok && body?.okay === false && error) {
		if (BOT_VERDICT.test(error)) throw captchaRefusal(provider, error);
		if (/spam/i.test(error)) throw new ProviderSubmissionNeedsHumanError(`${provider}'s abuse form (CleanDNS) held the report back as spam: ${error}`);
		throw new ProviderSubmissionRejectedError(`${provider}'s abuse form (CleanDNS) refused the report: ${error}`);
	}
	throw new Error(`${provider}'s abuse form (CleanDNS) answered the report with HTTP ${answer.status}: ${snippet(answer.text)}`);
}
