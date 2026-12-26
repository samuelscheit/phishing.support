import { afterEach, describe, expect, test } from "bun:test";

import { postJson } from "./client";

const realFetch = globalThis.fetch;
const answer = (response: Response | Error) => { globalThis.fetch = (async () => { if (response instanceof Error) throw response; return response; }) as unknown as typeof fetch; };
afterEach(() => { globalThis.fetch = realFetch; });

describe("postJson", () => {
	test("an unreadable or empty success cannot confirm an action or strand upload state", async () => {
		for (const response of [new Response('{"stream_id":'), new Response(null, { status: 204 }), Response.json(null)]) {
			answer(response);
			expect(await postJson("/x", {})).toEqual({ ok: false, error: "We couldn’t confirm the result. Check the current status before trying again." });
		}
	});

	test("a success returns the body", async () => {
		answer(Response.json({ stream_id: "s1" }));
		expect(await postJson("/x", { a: 1 })).toEqual({ ok: true, data: { stream_id: "s1" } });
	});

	test("the route's own error text is what a failure says, whatever the status", async () => {
		answer(Response.json({ error: "Only failed analyses can be retried." }, { status: 409 }));
		expect(await postJson("/x", undefined, "Retry failed")).toEqual({ ok: false, error: "Only failed analyses can be retried." });
	});

	test("a refusal carries the current version for comparing a concurrent edit", async () => {
		const current = { subject: "Case", body: "Edited elsewhere.", revision: 3 };
		answer(Response.json({ error: "Changed", current }, { status: 409 }));
		expect(await postJson("/x", {})).toEqual({ ok: false, error: "Changed", details: { current } });
	});

	test("an answer without error text says what failed and its HTTP status", async () => {
		answer(new Response("<html>Bad gateway</html>", { status: 502 }));
		expect(await postJson("/x", undefined, "Retry failed")).toEqual({ ok: false, error: "Retry failed (502)" });
		answer(Response.json({ error: "" }, { status: 500 }));
		expect(await postJson("/x", undefined, "Retry failed")).toEqual({ ok: false, error: "Retry failed (500)" });
	});

	test("a request that got no answer says only what failed", async () => {
		answer(new TypeError("fetch failed"));
		expect(await postJson("/x", undefined, "Retry failed")).toEqual({ ok: false, error: "Retry failed" });
	});
});
