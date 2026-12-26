import { describe, expect, test } from "bun:test";

import { handleEmailUpload } from "./email_upload";

function uploadRequest(files: Array<{ field?: string; name: string; content: string; type?: string }>): Request {
	const formData = new FormData();
	for (const item of files) {
		formData.append(item.field ?? "file", new File([item.content], item.name, { type: item.type ?? "message/rfc822" }));
	}
	return new Request("http://localhost/api/submissions/email", { method: "POST", body: formData });
}

describe("POST /api/submissions/email", () => {
	test("rejects a request with no files", async () => {
		const req = new Request("http://localhost/api/submissions/email", { method: "POST", body: new FormData() });
		const res = await handleEmailUpload(req, async () => 1n);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({ error: "No file uploaded" });
	});

	test("accepts a single .eml file under the file field", async () => {
		const seen: Array<{ eml: string; source?: string }> = [];
		const req = uploadRequest([{ field: "file", name: "lure.eml", content: "Subject: Verify\r\n\r\nHello" }]);

		const res = await handleEmailUpload(req, async (eml, options) => {
			seen.push({ eml: eml.toString(), source: options?.source });
			return 101n;
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			stream_id: "101",
			submissions: [{ name: "lure.eml", stream_id: "101" }],
		});
		expect(seen).toEqual([{ eml: "Subject: Verify\r\n\r\nHello", source: "web-upload" }]);
	});

	test("accepts multiple .eml files under the files field and preserves order", async () => {
		let nextId = 200n;
		const seen: string[] = [];
		const req = uploadRequest([
			{ field: "files", name: "first.eml", content: "Subject: First\r\n\r\nBody 1" },
			{ field: "files", name: "second.eml", content: "Subject: Second\r\n\r\nBody 2" },
			{ field: "files", name: "third.eml", content: "Subject: Third\r\n\r\nBody 3" },
		]);

		const res = await handleEmailUpload(req, async (eml) => {
			seen.push(eml.toString());
			return ++nextId;
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			stream_id: "201",
			submissions: [
				{ name: "first.eml", stream_id: "201" },
				{ name: "second.eml", stream_id: "202" },
				{ name: "third.eml", stream_id: "203" },
			],
		});
		expect(seen).toHaveLength(3);
	});

	test("reports per-file errors while still succeeding for valid files in a batch", async () => {
		const req = uploadRequest([
			{ field: "files", name: "empty.eml", content: "   \r\n" },
			{ field: "files", name: "valid.eml", content: "Subject: Valid\r\n\r\nBody" },
			{ field: "files", name: "broken.eml", content: "Subject: Broken\r\n\r\nBody" },
		]);

		const res = await handleEmailUpload(req, async (eml) => {
			if (eml.includes("Broken")) throw new Error("db failed");
			return 301n;
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			stream_id: "301",
			submissions: [
				{ name: "empty.eml", error: "Email file is empty" },
				{ name: "valid.eml", stream_id: "301" },
				{ name: "broken.eml", error: "Failed to create submission" },
			],
		});
	});

	test("returns 400 when all uploaded files are empty", async () => {
		const req = uploadRequest([
			{ field: "files", name: "a.eml", content: "" },
			{ field: "files", name: "b.eml", content: "  " },
		]);

		const res = await handleEmailUpload(req, async () => 1n);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: "All uploaded email files are empty",
			submissions: [
				{ name: "a.eml", error: "Email file is empty" },
				{ name: "b.eml", error: "Email file is empty" },
			],
		});
	});
});
