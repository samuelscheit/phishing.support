import { NextRequest, NextResponse } from "next/server";
import { getReporterMetadata } from "@/lib/http/reporter_metadata";
import { checkReceiptLink, createWebsiteReceipt, WebsiteSubmissionInputError } from "@/lib/submissions/website";
import { isRecord } from "@/lib/util/values";
import { MAX_SNAPSHOT_BYTES } from "@/lib/submissions/receipt_link";
import { parseReporterInstructions } from "@/lib/submissions/instructions";

export const runtime = "nodejs";

/** Buffer.from(..., "base64") silently drops bad bytes. Never turn a bad upload into a live visit. */
function readSnapshot(value: unknown): Buffer | undefined {
	if (value === undefined) return;
	const malformed = () => new WebsiteSubmissionInputError("Choose a valid, non-empty MHTML file.");
	if (typeof value !== "string") throw malformed();
	const data = value.trim().replace(/^data:[^,]*;base64,/i, "");
	const tooLarge = () => new WebsiteSubmissionInputError("MHTML snapshot too large", 413);
	if (data.length > 4 * Math.ceil(MAX_SNAPSHOT_BYTES / 3)) throw tooLarge();
	const bytes = Buffer.from(data, "base64");
	if (!bytes.byteLength || bytes.toString("base64") !== data) throw malformed();
	if (bytes.byteLength > MAX_SNAPSHOT_BYTES) throw tooLarge();
	return bytes;
}

function receiptResponse(submission: Awaited<ReturnType<typeof createWebsiteReceipt>>) {
	return NextResponse.json({ stream_id: submission.id.toString(), receipt_id: submission.receiptId, status: submission.status });
}

export async function POST(req: NextRequest) {
	try {
		const body: unknown = await req.json().catch(() => undefined);
		if (!isRecord(body)) throw new WebsiteSubmissionInputError("Expected a JSON object.");
		if ("receipt_id" in body || "stream_id" in body) {
			const { stream_id, receipt_id, recheck } = body;
			if (typeof stream_id !== "string" || typeof receipt_id !== "string" || recheck !== true || Object.keys(body).length !== 3) {
				throw new WebsiteSubmissionInputError("Check a receipt using only its case ID and receipt ID.");
			}
			const submission = await checkReceiptLink(stream_id, receipt_id, await getReporterMetadata(req));
			return receiptResponse(submission);
		}
		const { url, mhtml_base64, recheck, instructions: rawInstructions } = body;
		if (typeof url !== "string" || !url.trim()) throw new WebsiteSubmissionInputError("URL is required");
		const parsed = parseReporterInstructions(rawInstructions);
		if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
		const { instructions } = parsed;

		if (recheck !== undefined && typeof recheck !== "boolean") throw new WebsiteSubmissionInputError("recheck must be a boolean.");
		if (recheck && mhtml_base64 !== undefined) throw new WebsiteSubmissionInputError("Choose either a saved page or a live check.");
		const mhtmlSnapshot = readSnapshot(mhtml_base64);
		const reporter = await getReporterMetadata(req);
		const submission = await createWebsiteReceipt({ url, ...(instructions ? { instructions } : {}), mhtmlSnapshot, recheck: recheck === true, ...reporter });

		return receiptResponse(submission);
	} catch (err) {
		if (err instanceof WebsiteSubmissionInputError) {
			return NextResponse.json({ error: err.message }, { status: err.status });
		}
		console.error("Submission error:", err);
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
