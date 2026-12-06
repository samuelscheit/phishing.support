import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The operator area (campaigns, criminal referrals, approvals) is protected by
 * `OPERATOR_PASSWORD` (at least 16 characters). Browsers sign in through `/login`
 * and receive a signed `HttpOnly` session cookie; programmatic callers may also
 * authenticate with an `Authorization: Basic` header.
 */
export const OPERATOR_SESSION_COOKIE = "phishing_operator_session";
export const OPERATOR_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_OPERATOR_REDIRECT = "/operator/campaigns";

function configuredPassword(env: Record<string, string | undefined>): string | undefined {
	const password = env.OPERATOR_PASSWORD;
	return password && password.length >= 16 ? password : undefined;
}

function sessionSecret(password: string): Buffer {
	return createHash("sha256").update(`phishing.support:operator-session:v1:${password}`).digest();
}

function signPayload(payload: string, password: string): string {
	return createHmac("sha256", sessionSecret(password)).update(payload).digest("base64url");
}

function constantTimeStringEqual(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

/** Verify a raw operator password in constant time. */
export function verifyOperatorPassword(candidate: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
	const password = configuredPassword(env);
	if (!password || !candidate) return false;
	return constantTimeStringEqual(candidate, password);
}

/** Issue a signed stateless session token bound to `OPERATOR_PASSWORD`. */
export function createOperatorSessionToken(env: Record<string, string | undefined> = process.env, now = Date.now()): string | undefined {
	const password = configuredPassword(env);
	if (!password) return undefined;
	const expiresAt = now + OPERATOR_SESSION_MAX_AGE_SECONDS * 1000;
	const nonce = randomBytes(16).toString("base64url");
	const payload = `${now}.${expiresAt}.${nonce}`;
	return `${payload}.${signPayload(payload, password)}`;
}

/** Validate a signed operator session token and check expiry. */
export function isOperatorSessionToken(token: string | null | undefined, env: Record<string, string | undefined> = process.env, now = Date.now()): boolean {
	const password = configuredPassword(env);
	if (!password || !token) return false;
	const parts = token.split(".");
	if (parts.length !== 4) return false;
	const [issuedStr, expiresStr, nonce, signature] = parts as [string, string, string, string];
	if (!issuedStr || !expiresStr || !nonce || !signature) return false;
	const issuedAt = Number(issuedStr);
	const expiresAt = Number(expiresStr);
	if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt <= now || issuedAt > now + 60_000) return false;
	const expected = signPayload(`${issuedStr}.${expiresStr}.${nonce}`, password);
	return constantTimeStringEqual(signature, expected);
}

/** Extract a named cookie value from a raw HTTP `Cookie` header. */
export function readCookieFromHeader(cookieHeader: string | null | undefined, name: string): string | undefined {
	if (!cookieHeader) return undefined;
	for (const part of cookieHeader.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		const key = part.slice(0, index).trim();
		if (key !== name) continue;
		const value = part.slice(index + 1).trim();
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	return undefined;
}

export function isOperatorCookieHeader(cookieHeader: string | null | undefined, env: Record<string, string | undefined> = process.env, now = Date.now()): boolean {
	const token = readCookieFromHeader(cookieHeader, OPERATOR_SESSION_COOKIE);
	return isOperatorSessionToken(token, env, now);
}

export function isOperatorAuthorization(header: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
	const password = configuredPassword(env);
	if (!password || !header?.startsWith("Basic ")) return false;
	let decoded: string;
	try {
		decoded = Buffer.from(header.slice("Basic ".length).trim(), "base64").toString("utf8");
	} catch {
		return false;
	}
	const separator = decoded.indexOf(":");
	if (separator < 0) return false;
	return constantTimeStringEqual(decoded.slice(separator + 1), password);
}

/** Check whether an incoming HTTP request carries valid operator credentials (session cookie or Basic header). */
export function isOperatorRequest(request: { headers: Pick<Headers, "get"> }, env: Record<string, string | undefined> = process.env, now = Date.now()): boolean {
	if (isOperatorCookieHeader(request.headers.get("cookie"), env, now)) return true;
	return isOperatorAuthorization(request.headers.get("authorization"), env);
}

/** Sanitize a post-login redirect target so it stays strictly inside `/operator`. */
export function safeOperatorRedirect(next: string | null | undefined): string {
	if (!next) return DEFAULT_OPERATOR_REDIRECT;
	const trimmed = next.trim();
	if (!trimmed.startsWith("/operator") || trimmed.startsWith("//") || trimmed.includes("\r") || trimmed.includes("\n")) {
		return DEFAULT_OPERATOR_REDIRECT;
	}
	return trimmed;
}

/** Build the `Set-Cookie` header value for an operator session. */
export function operatorSessionCookieHeader(token: string, secure: boolean): string {
	return `${OPERATOR_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${OPERATOR_SESSION_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
}

/** Build the `Set-Cookie` header value that clears the operator session cookie. */
export function operatorClearSessionCookieHeader(secure: boolean): string {
	return `${OPERATOR_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** The answer to an unauthenticated API request (JSON 401 without WWW-Authenticate, so browsers never show a Basic Auth popup). */
export function operatorChallenge(): Response {
	return Response.json(
		{ error: "Operator login required." },
		{
			status: 401,
			headers: { "Cache-Control": "no-store" },
		},
	);
}
