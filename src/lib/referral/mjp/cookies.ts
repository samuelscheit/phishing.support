import { OperatorActionError } from "../../abuse/approval/drafted_mail";

export type MjpCredentials = {
	jsessionId: string;
	xsrfToken: string;
};

export class MjpCredentialsError extends OperatorActionError {
	constructor(message: string) {
		super(message);
		this.name = "MjpCredentialsError";
	}
}

const SAFE_TOKEN = /^[A-Za-z0-9._~:/+-]{4,512}$/;

function cleanToken(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const trimmed = value.trim().replace(/^['"]+|['"]+$/g, "").replace(/;$/, "").trim();
	return trimmed || undefined;
}

function validateToken(name: string, value: string | undefined): string {
	const cleaned = cleanToken(value);
	if (!cleaned) throw new MjpCredentialsError(`${name} fehlt. Bitte einen vollständigen cURL-Befehl, Cookie-Header oder JSESSIONID + XSRF-TOKEN angeben.`);
	if (/[\r\n\s;]/.test(cleaned) || !SAFE_TOKEN.test(cleaned)) {
		throw new MjpCredentialsError(`${name} enthält ungültige Zeichen.`);
	}
	return cleaned;
}

/**
 * Extracts `JSESSIONID` and `XSRF-TOKEN` from:
 * - explicit `{ jsessionId, xsrfToken }` fields,
 * - a pasted `curl` command (Chrome/Firefox "Copy as cURL" with `-H 'cookie: ...'`, `-b '...'`, `--cookie`, `-H 'x-xsrf-token: ...'`),
 * - or a raw `Cookie:` header / semicolon-separated cookie string.
 */
export function parseMjpCredentials(input: { raw?: string; jsessionId?: string; xsrfToken?: string }): MjpCredentials {
	let jsessionId = cleanToken(input.jsessionId);
	let xsrfToken = cleanToken(input.xsrfToken);

	const raw = input.raw?.trim();
	if (raw) {
		// Unwrap shell line continuations (`\\\n`) and ANSI-C quoting `$'...'`.
		const normalized = raw.replace(/\\\r?\n/g, " ").replace(/\$'/g, "'");

		if (!jsessionId) {
			const match = normalized.match(/\bJSESSIONID=([^;\s'"`\\]+)/i);
			if (match?.[1]) jsessionId = cleanToken(match[1]);
		}
		if (!xsrfToken) {
			const cookieMatch = normalized.match(/\bXSRF-TOKEN=([^;\s'"`\\]+)/i);
			if (cookieMatch?.[1]) xsrfToken = cleanToken(cookieMatch[1]);
		}
		if (!xsrfToken) {
			const headerMatch = normalized.match(/\bx-xsrf-token\s*:\s*([^;\s'"`\\]+)/i);
			if (headerMatch?.[1]) xsrfToken = cleanToken(headerMatch[1]);
		}
	}

	return {
		jsessionId: validateToken("JSESSIONID", jsessionId),
		xsrfToken: validateToken("XSRF-TOKEN", xsrfToken),
	};
}

/**
 * Reads `Set-Cookie` headers returned by `api.mjp.justiz.de` and extracts any
 * rotated `JSESSIONID` or `XSRF-TOKEN` values so the stored session stays valid.
 */
export function extractRotatedCookies(headers: Headers): Partial<MjpCredentials> {
	const rawList =
		typeof headers.getSetCookie === "function"
			? headers.getSetCookie()
			: headers.get("set-cookie")
				? [headers.get("set-cookie")!]
				: [];

	const rotated: Partial<MjpCredentials> = {};
	for (const entry of rawList) {
		// Handle comma-joined Set-Cookie values if getSetCookie wasn't available.
		const parts = entry.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
		for (const part of parts) {
			const jMatch = part.match(/^\s*JSESSIONID=([^;\s]+)/i);
			if (jMatch?.[1] && SAFE_TOKEN.test(jMatch[1])) rotated.jsessionId = jMatch[1];
			const xMatch = part.match(/^\s*XSRF-TOKEN=([^;\s]+)/i);
			if (xMatch?.[1] && SAFE_TOKEN.test(xMatch[1])) rotated.xsrfToken = xMatch[1];
		}
	}
	return rotated;
}
