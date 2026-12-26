import { describe, expect, test } from "bun:test";

import {
	createOperatorSessionToken,
	isOperatorAuthorization,
	isOperatorCookieHeader,
	isOperatorRequest,
	isOperatorSessionToken,
	OPERATOR_SESSION_COOKIE,
	OPERATOR_SESSION_MAX_AGE_SECONDS,
	operatorChallenge,
	safeOperatorRedirect,
	verifyOperatorPassword,
} from "./operator_auth";

const env = { OPERATOR_PASSWORD: "correct horse battery staple" };
const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString("base64")}`;

describe("operator login", () => {
	test("accepts the configured password with any user name", () => {
		expect(verifyOperatorPassword("correct horse battery staple", env)).toBe(true);
		expect(verifyOperatorPassword("wrong password value here", env)).toBe(false);
		expect(isOperatorAuthorization(basic("operator:correct horse battery staple"), env)).toBe(true);
		expect(isOperatorAuthorization(basic("samuel:correct horse battery staple"), env)).toBe(true);
	});

	test("refuses a wrong, missing or malformed credential", () => {
		expect(isOperatorAuthorization(basic("operator:correct horse battery stapl"), env)).toBe(false);
		expect(isOperatorAuthorization(basic("correct horse battery staple"), env)).toBe(false);
		expect(isOperatorAuthorization("Bearer correct horse battery staple", env)).toBe(false);
		expect(isOperatorAuthorization(undefined, env)).toBe(false);
	});

	test("lets nobody in without a strong configured password", () => {
		expect(isOperatorAuthorization(basic("operator:"), {})).toBe(false);
		expect(isOperatorAuthorization(basic("operator:short"), { OPERATOR_PASSWORD: "short" })).toBe(false);
		expect(createOperatorSessionToken({})).toBeUndefined();
		expect(createOperatorSessionToken({ OPERATOR_PASSWORD: "short" })).toBeUndefined();
	});

	test("issues and verifies signed session cookies and rejects tampered or expired tokens", () => {
		const now = 1_700_000_000_000;
		const token = createOperatorSessionToken(env, now);
		expect(token).toBeDefined();
		expect(isOperatorSessionToken(token, env, now + 1000)).toBe(true);
		expect(isOperatorCookieHeader(`other=1; ${OPERATOR_SESSION_COOKIE}=${encodeURIComponent(token!)}`, env, now + 1000)).toBe(true);
		expect(isOperatorRequest({ headers: new Headers({ cookie: `${OPERATOR_SESSION_COOKIE}=${encodeURIComponent(token!)}` }) }, env, now + 1000)).toBe(true);

		// Expired token
		expect(isOperatorSessionToken(token, env, now + OPERATOR_SESSION_MAX_AGE_SECONDS * 1000 + 1)).toBe(false);
		// Tampered signature
		expect(isOperatorSessionToken(`${token}x`, env, now + 1000)).toBe(false);
		// Different password invalidates existing tokens
		expect(isOperatorSessionToken(token, { OPERATOR_PASSWORD: "another strong password value" }, now + 1000)).toBe(false);
	});

	test("sign-in defaults to the inbox and preserves a requested operator page", () => {
		expect(safeOperatorRedirect("/operator/campaigns?de=1")).toBe("/operator/campaigns?de=1");
		expect(safeOperatorRedirect("/operator/approvals")).toBe("/operator/approvals");
		expect(safeOperatorRedirect("https://evil.example/operator")).toBe("/operator/approvals");
		expect(safeOperatorRedirect("//evil.example/operator")).toBe("/operator/approvals");
		expect(safeOperatorRedirect("/")).toBe("/operator/approvals");
		expect(safeOperatorRedirect(undefined)).toBe("/operator/approvals");
	});

	test("returns 401 JSON without WWW-Authenticate so browsers never open a Basic Auth popup", () => {
		const response = operatorChallenge();
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBeNull();
	});
});
