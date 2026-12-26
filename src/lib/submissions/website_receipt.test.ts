import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/submissions/website/route";
import { getDb } from "../db";
import { reportConfirmedWebsiteAbuse } from "../abuse/submission_reports";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { queuedVisits, runQueuedVisits } from "../website/visit_queue/test_helpers";
import { createWebsiteReceipt, getWebsiteReceipt } from "./website";

useTemporaryDatabase();

const post = (body: Record<string, unknown>) => POST(new NextRequest("http://localhost/api/submissions/website", {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body),
}));

async function submit(body: Record<string, unknown>) {
	const response = await post(body);
	expect(response.status).toBe(200);
	const result = await response.json() as { stream_id: string; receipt_id: string; status: string };
	expect(result.receipt_id).toBeString();
	return result;
}

describe("website receipts", () => {
	test("if a pending visit already reached the requested link, a stale receipt adds no duplicate work", async () => {
		const url = "https://shop.example/login";
		const through = "https://shop.example/pay";
		const first = await submit({ url });
		const receipt = await submit({ url: through });
		await runQueuedVisits(async ({ submissionId }) => {
			await SubmissionsEntity.update(submissionId, { status: "reported", data: { kind: "website", website: {
				url, routes: [{ hops: [{ index: 0, url: through, hostname: "shop.example", status: 200, contentCaptured: true }] }],
			} } });
		});
		const result = await submit({ stream_id: first.stream_id, receipt_id: receipt.receipt_id, recheck: true });
		expect(result.status).toBe("reported");
		expect(await queuedVisits()).toHaveLength(0);
	});

	test("different tenants keep independent cases and receipts cannot be replayed across them", async () => {
		const one = await submit({ url: "https://docs.google.com/forms/d/e/first/viewform" });
		const two = await submit({ url: "https://docs.google.com/forms/d/e/second/viewform" });
		expect(one.stream_id).not.toBe(two.stream_id);
		const same = await submit({ url: "https://docs.google.com/forms/d/e/first/viewform?page=2" });
		expect(same.stream_id).toBe(one.stream_id);
		expect((await post({ stream_id: two.stream_id, receipt_id: same.receipt_id, recheck: true })).status).toBe(404);
		expect(await queuedVisits()).toHaveLength(2);
	});

	test.each(["review", "retracted"] as const)("a %s case cannot be bypassed by requesting a path check", async (status) => {
		const original = await submit({ url: "https://shop.example/login" });
		await runQueuedVisits(async ({ submissionId }) => { await SubmissionsEntity.update(submissionId, { status }); });
		const next = "https://shop.example/second";
		const duplicate = await submit({ url: next });
		expect(duplicate.status).toBe(status);
		expect((await post({ stream_id: original.stream_id, receipt_id: duplicate.receipt_id, recheck: true })).status).toBe(409);
		expect((await post({ url: next, recheck: true })).status).toBe(409);
		expect(await queuedVisits()).toHaveLength(0);
	});

	test("a mail worker that lost its lease before commit cannot queue its link", async () => {
		await expect(createWebsiteReceipt({
			url: "https://shop.example/login", source: "email:84",
			assertCurrent: () => { throw new Error("lease lost"); },
		})).rejects.toThrow("lease lost");
		expect(await queuedVisits()).toHaveLength(0);
		expect(await SubmissionsEntity.findIdByDedupeKey("website-shop.example")).toBeUndefined();
	});

	test("empty, malformed and ambiguous snapshot requests never cause a live visit", async () => {
		const url = "https://shop.example/login";
		for (const invalid of ["", "!!!", "AAAA_", "A", "A=BB", "data:text/html;base64,", 1, [], false, null]) {
			expect((await post({ url, mhtml_base64: invalid })).status).toBe(400);
		}
		expect((await post({ url, recheck: true, mhtml_base64: "YQ==" })).status).toBe(400);
		expect((await post({ url, recheck: "false" })).status).toBe(400);
		expect((await post({ url: 8 })).status).toBe(400);
		expect(await queuedVisits()).toHaveLength(0);
	});

	test("saved pages on existing sites are analyzed once for each distinct file, separate from live checks", async () => {
		const url = "https://shop.example/login";
		const first = await submit({ url });
		const snapshots = ["first snapshot", "first snapshot", "another snapshot"];
		const submitted = await Promise.all(snapshots.map((text) => submit({ url, mhtml_base64: Buffer.from(text).toString("base64") })));
		const aliases = await Promise.all(submitted.map(({ receipt_id }) => getWebsiteReceipt(first.stream_id, receipt_id)));
		expect(aliases[0]?.visitSubmissionId).toBeTruthy();
		expect(aliases[1]?.visitSubmissionId).toBe(aliases[0]?.visitSubmissionId);
		expect(aliases[2]?.visitSubmissionId).not.toBe(aliases[0]?.visitSubmissionId);
		const seen: string[] = [];
		await runQueuedVisits(async ({ mhtmlSnapshot }) => { seen.push(mhtmlSnapshot?.toString() ?? "live"); });
		expect(seen).toEqual(["live", "first snapshot", "another snapshot"]);
	});

	test("checking an unseen path from a receipt keeps its link stable and cannot switch sites", async () => {
		const first = await submit({ url: "https://shop.example/login" });
		const nextPath = "https://shop.example/pay?step=2";
		const received = await submit({ url: nextPath, instructions: { analysis: "Look for the invoice." } });
		const request = { stream_id: first.stream_id, receipt_id: received.receipt_id, recheck: true };
		expect((await post({ ...request, stream_id: "99" })).status).toBe(404);
		expect((await post({ ...request, url: "https://somewhere-else.example/" })).status).toBe(400);
		expect(await queuedVisits()).toHaveLength(1);
		const [left, right] = await Promise.all([submit(request), submit(request)]);
		expect(left).toEqual(received);
		expect(right).toEqual(left);
		const item = await getWebsiteReceipt(left.stream_id, left.receipt_id);
		const starts: Array<{ url: string; instruction?: string }> = [];
		expect(await runQueuedVisits(async ({ url, instructions }) => { starts.push({ url, instruction: instructions?.analysis }); }))
			.toEqual([BigInt(first.stream_id), item!.visitSubmissionId!]);
		expect(starts).toEqual([{ url: "https://shop.example/login" }, { url: nextPath, instruction: "Look for the invoice." }]);
	});

	test("an explicit check of a different path keeps one provider report and one pending visit", async () => {
		const first = await submit({ url: "https://shop.example.com/login" });
		const seen: string[] = [];
		const reports: bigint[] = [];
		const visit = async ({ url, submissionId }: { url: string; submissionId: bigint }) => {
			seen.push(url);
			const { reportId } = await reportConfirmedWebsiteAbuse({
				urls: [url], submissionId, reporter: {}, analysisText: "A credential form.",
				finding: { finding: "phishing", phishingBasis: "credential_theft" },
			});
			reports.push(reportId);
			await SubmissionsEntity.update(submissionId, { status: "reported" });
		};
		await runQueuedVisits(visit);
		const url = "https://shop.example.com/invoice?a=2#page";
		const [left, right] = await Promise.all([submit({ url, recheck: true }), submit({ url, recheck: true })]);
		expect([left.stream_id, right.stream_id]).toEqual([first.stream_id, first.stream_id]);
		const receipts = await Promise.all([left, right].map(({ stream_id, receipt_id }) => getWebsiteReceipt(stream_id, receipt_id)));
		expect(receipts[0]?.visitSubmissionId).toBeTruthy();
		expect(receipts[1]?.visitSubmissionId).toBe(receipts[0]?.visitSubmissionId);
		expect(await runQueuedVisits(visit)).toEqual([receipts[0]!.visitSubmissionId!]);
		expect(seen).toEqual(["https://shop.example.com/login", url]);
		expect(reports).toEqual([reports[0]!, reports[0]!]);
		expect((await SubmissionsEntity.get(BigInt(first.stream_id)))?.data).toMatchObject({ website: { url: "https://shop.example.com/login" } });
	});

	test("if the receipt cannot commit, retry can still queue the original snapshot exactly once", async () => {
		const db = await getDb();
		const options = { url: "https://shop.example/login", mhtmlSnapshot: Buffer.from("saved page") };
		db.$client.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON website_receipts BEGIN SELECT RAISE(ABORT, 'write interrupted'); END;");
		await expect(createWebsiteReceipt(options)).rejects.toThrow("write interrupted");
		expect(await SubmissionsEntity.findIdByDedupeKey("website-shop.example")).toBeUndefined();
		expect(await queuedVisits()).toHaveLength(0);
		db.$client.exec("DROP TRIGGER fail_receipt");
		const receipt = await createWebsiteReceipt(options);
		const analyzed: string[] = [];
		expect(await runQueuedVisits(async ({ mhtmlSnapshot }) => { analyzed.push(mhtmlSnapshot?.toString() ?? "live"); })).toEqual([receipt.id]);
		expect(analyzed).toEqual(["saved page"]);
	});

	test("replaying a mail handoff returns its original receipt, including concurrent attempts", async () => {
		const options = { url: "https://shop.example/login", source: "email:84" };
		const [first, again] = await Promise.all([createWebsiteReceipt(options), createWebsiteReceipt(options)]);
		expect(again).toEqual(first);
		const differentMail = await createWebsiteReceipt({ ...options, source: "email:85" });
		const anotherLink = await createWebsiteReceipt({ ...options, url: "https://shop.example/link" });
		expect(new Set([first.receiptId, differentMail.receiptId, anotherLink.receiptId]).size).toBe(3);
		expect(await queuedVisits()).toHaveLength(1);
	});

	test("two paths share their site case but each receipt remembers the exact link requested", async () => {
		const first = await submit({ url: "https://shop.example/login" });
		const url = "https://shop.example/pay?step=2#cards";
		const second = await submit({ url: `  ${url}  ` });
		expect(second.stream_id).toBe(first.stream_id);
		expect(second.receipt_id).not.toBe(first.receipt_id);
		expect(await getWebsiteReceipt(first.stream_id, first.receipt_id)).toMatchObject({ requestedUrl: "https://shop.example/login" });
		expect(await getWebsiteReceipt(second.stream_id, second.receipt_id)).toMatchObject({ requestedUrl: url, visitSubmissionId: null });
		expect(await getWebsiteReceipt("22", second.receipt_id)).toBeUndefined();
		expect(await queuedVisits()).toHaveLength(1);
	});
});
