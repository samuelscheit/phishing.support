import { describe, expect, spyOn, test } from "bun:test";

import { SubmissionsEntity } from "@/lib/db/entities/submissions";
import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import OpenGraphImage from "./opengraph-image";
import TwitterImage from "./twitter-image";

useTemporaryDatabase();

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function expectPngResponse(response: Response): Promise<Uint8Array> {
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("image/png");
	const bytes = new Uint8Array(await response.arrayBuffer());
	expect([...bytes.slice(0, 8)]).toEqual(PNG_SIGNATURE);
	return bytes;
}

describe("submission share-card image routes", () => {
	test("renders the not-found card without throwing on malformed or out-of-range IDs (opengraph-image & twitter-image)", async () => {
		const getSpy = spyOn(SubmissionsEntity, "get");
		try {
			for (const badId of [
				"373596890064752663nnOrigin-server",
				"not-a-number",
				"",
				"-42",
				"9223372036854775808",
				"99999999999999999999",
				"0x1234",
				" 123 ",
			]) {
				const og = await OpenGraphImage({ params: Promise.resolve({ id: badId }) });
				await expectPngResponse(og);
				const tw = await TwitterImage({ params: Promise.resolve({ id: badId }) });
				await expectPngResponse(tw);
			}
			expect(getSpy).not.toHaveBeenCalled();
		} finally {
			getSpy.mockRestore();
		}
	});

	test("renders the not-found card for a valid numeric ID that does not exist, and a submission card when it exists", async () => {
		const missing = await OpenGraphImage({ params: Promise.resolve({ id: "123456789012345" }) });
		const missingBytes = await expectPngResponse(missing);

		const id = await SubmissionsEntity.create({
			id: 373596890064752663n,
			kind: "website",
			data: {
				kind: "website",
				website: {
					url: "https://login-example-phish.test/signin",
					routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in" }] }],
				},
			},
			dedupeKey: "website-login-example-phish.test",
			status: "reported",
		});

		const found = await OpenGraphImage({ params: Promise.resolve({ id: id.toString() }) });
		const foundBytes = await expectPngResponse(found);
		expect(Buffer.compare(Buffer.from(foundBytes), Buffer.from(missingBytes))).not.toBe(0);
	});
});
