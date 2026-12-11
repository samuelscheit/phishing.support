import { describe, expect, test } from "bun:test";

import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { GET } from "./route";

useTemporaryDatabase();

const get = (id: string, headers?: Record<string, string>) =>
	GET(new Request(`http://localhost/api/submissions/${id}`, { headers }), { params: Promise.resolve({ id }) });

describe("GET /api/submissions/[id]", () => {
	test("returns 404 when the submission does not exist", async () => {
		const res = await get("999999");
		expect(res.status).toBe(404);
	});

	test("returns ETag and responds 304 Not Modified when If-None-Match matches", async () => {
		await SubmissionsEntity.create({
			id: 42n,
			kind: "website",
			data: { kind: "website", website: { url: "https://phish.example.com/" } },
			dedupeKey: "submission-route-test",
			status: "reported",
		});

		const first = await get("42");
		expect(first.status).toBe(200);
		expect(first.headers.get("cache-control")).toBe("no-cache");
		const etag = first.headers.get("etag");
		expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
		const payload = await first.json();
		expect(payload.id).toBe("42");

		const cached = await get("42", { "If-None-Match": etag! });
		expect(cached.status).toBe(304);
		expect(cached.headers.get("etag")).toBe(etag);
		expect(await cached.text()).toBe("");

		const listMatch = await get("42", { "If-None-Match": `"other", ${etag}` });
		expect(listMatch.status).toBe(304);

		const starMatch = await get("42", { "If-None-Match": "*" });
		expect(starMatch.status).toBe(304);

		const mismatch = await get("42", { "If-None-Match": 'W/"stale"' });
		expect(mismatch.status).toBe(200);
		expect(mismatch.headers.get("etag")).toBe(etag);
	});

	test("returns 200 with a new ETag after the submission changes", async () => {
		await SubmissionsEntity.create({
			id: 43n,
			kind: "website",
			data: { kind: "website", website: { url: "https://phish2.example.com/" } },
			dedupeKey: "submission-route-change-test",
			status: "running",
		});

		const first = await get("43");
		const firstEtag = first.headers.get("etag")!;

		await SubmissionsEntity.update(43n, { status: "reported", info: "Confirmed phishing" });

		const second = await get("43", { "If-None-Match": firstEtag });
		expect(second.status).toBe(200);
		const secondEtag = second.headers.get("etag")!;
		expect(secondEtag).not.toBe(firstEtag);
		const payload = await second.json();
		expect(payload.status).toBe("reported");
	});
});
