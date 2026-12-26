import { afterAll, beforeAll } from "bun:test";

/** An authenticated operator action, delivered directly to a route handler. */
export function useOperatorRequest() {
	const original = process.env.OPERATOR_PASSWORD;
	const password = "test-operator-action";
	beforeAll(() => { process.env.OPERATOR_PASSWORD = password; });
	afterAll(() => {
		if (original === undefined) delete process.env.OPERATOR_PASSWORD;
		else process.env.OPERATOR_PASSWORD = original;
	});
	return (path: string, body: unknown) => new Request(`https://example.test/api/operator/${path}`, {
		method: "POST",
		headers: { authorization: `Basic ${btoa("operator:" + password)}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}
