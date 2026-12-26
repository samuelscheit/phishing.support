import { isRecord } from "../util/values";

export type PostResult<T> = { ok: true; data: T } | { ok: false; error: string; details?: Record<string, unknown> };

/**
 * POST to one of our own API routes from the browser. A JSON-able `body` is
 * sent as JSON, a `FormData` as multipart. Never throws: a failed request, a
 * non-2xx answer and an unreadable body all come back as `{ ok: false }`.
 * A success with an unreadable body cannot establish whether the write took effect.
 */
export async function postJson<T = unknown>(url: string, body?: unknown, failure = "The request failed."): Promise<PostResult<T>> {
	const init: RequestInit = body === undefined ? { method: "POST" } : body instanceof FormData ? { method: "POST", body } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
	const response = await fetch(url, init).catch(() => undefined);
	const data: unknown = await response?.json().catch(() => undefined);
	if (response?.ok) {
		if (data == null) return { ok: false, error: "We couldn’t confirm the result. Check the current status before trying again." };
		return { ok: true, data: data as T };
	}
	const { error, ...details } = isRecord(data) ? data : {};
	const message = typeof error === "string" && error ? error : response ? `${failure} (${response.status})` : failure;
	return { ok: false, error: message, ...(Object.keys(details).length ? { details } : {}) };
}
