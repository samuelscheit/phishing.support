import { BrowserFormError, type BrowserFormResponse } from "./browser_form";
import type { CleanDnsForm, CleanDnsSession } from "./cleandns";

/** Test support: a fake browser on CleanDNS's form page, answering its API as production did on 2026-12-06. */

export type CleanDnsAnswer = BrowserFormResponse & { headers: Record<string, string> };
export type CleanDnsRequest = { method: string; url: string; headers: Record<string, string> | undefined; json: unknown; binary: { base64: string; mimeType: string } | undefined; credentials: string | undefined };
export type CleanDnsHandler = (request: CleanDnsRequest) => CleanDnsAnswer | Error | undefined;

export const cleanDnsAnswer = (json: unknown, status = 200): CleanDnsAnswer => ({ status, text: JSON.stringify(json), json, headers: {} });
export const REALM = "anonymous-6b151f582eab15e20bb6084c";
export const TOKEN = "03AFcWeA-enterprise-token";

/** CleanDNS's answers by path; `override` answers first, by returning one. */
export function fakeCleanDnsSession(form: CleanDnsForm, override: CleanDnsHandler = () => undefined, token: () => Promise<string> = async () => TOKEN) {
	const requests: CleanDnsRequest[] = [];
	const evaluated: unknown[] = [];
	let closed = 0;
	const session: CleanDnsSession = {
		request: async (init) => {
			const request: CleanDnsRequest = { method: init.method, url: init.url, headers: init.headers as never, json: init.json, binary: init.binary, credentials: init.credentials };
			requests.push(request);
			const answer = override(request) ?? defaultAnswer(form, request);
			if (answer instanceof Error) throw answer;
			return answer;
		},
		evaluate: (async (_probe: unknown, argument: unknown) => { evaluated.push(argument); return token(); }) as never,
		clickAll: async () => { throw new Error("not used"); },
		close: async () => { closed++; },
	};
	return { session, requests, evaluated, closed: () => closed };
}

function defaultAnswer(form: CleanDnsForm, request: CleanDnsRequest): CleanDnsAnswer {
	const url = new URL(request.url);
	if (request.url === `${form.api}/session/create`) return cleanDnsAnswer({ email: `${REALM.replace("-", "+")}@anonymous.cleandns.space`, anonymous: true, disabled: false, identity: { stitch_id: REALM } });
	if (request.url === `${form.api}/dal/functions/abuseForm_getSignedUrl`) {
		const { key } = request.json as { key: string };
		return cleanDnsAnswer(`https://${form.evidenceBucket}.storage.googleapis.com/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=abc`);
	}
	if (url.host === `${form.evidenceBucket}.storage.googleapis.com` && request.method === "PUT") return { status: 200, text: "", json: undefined, headers: {} };
	if (request.url === form.ipEchoUrl) return { status: 200, text: "109.199.115.133\n", json: undefined, headers: {} };
	if (request.url === `${form.api}/dal/functions/abuseForm_createClientAbuseReport`) return cleanDnsAnswer({ okay: true });
	throw new BrowserFormError("request", `unexpected request ${request.method} ${request.url}`);
}
