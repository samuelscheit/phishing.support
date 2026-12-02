import { NextRequest, NextResponse } from "next/server";
import { getReporterMetadata } from "@/lib/http/reporter_metadata";
import { createWebsiteSubmission, WebsiteSubmissionInputError } from "@/lib/submissions/website";
import { parseReporterInstructions } from "@/lib/submissions/instructions";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
	try {
		const { url, mhtml_base64, rereport, instructions: rawInstructions } = (await req.json()) as { url?: string; mhtml_base64?: string; rereport?: boolean; instructions?: unknown };

		if (!url) {
			return NextResponse.json({ error: "URL is required" }, { status: 400 });
		}
		const parsed = parseReporterInstructions(rawInstructions);
		if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
		const { instructions } = parsed;

		let mhtmlSnapshot: Buffer | undefined;
		if (mhtml_base64) {
			const trimmed = String(mhtml_base64).trim();
			const base64 = trimmed.startsWith("data:") ? trimmed.slice(trimmed.indexOf(",") + 1) : trimmed;
			try {
				mhtmlSnapshot = Buffer.from(base64, "base64");
			} catch {
				return NextResponse.json({ error: "Invalid mhtml_base64" }, { status: 400 });
			}

			// Basic safety bound: avoid extremely large payloads.
			const MAX_MHTML_BYTES = 25 * 1024 * 1024;
			if (mhtmlSnapshot.byteLength > MAX_MHTML_BYTES) {
				return NextResponse.json({ error: "MHTML snapshot too large" }, { status: 413 });
			}
		}

		const reporter = await getReporterMetadata(req);
		const submission = await createWebsiteSubmission({ url, ...(instructions ? { instructions } : {}), mhtmlSnapshot, rereport: rereport === true, ...reporter });

		// The id is the case's live stream: its events start when the visit queue reaches it.
		return NextResponse.json({ stream_id: submission.id.toString(), status: submission.status });
	} catch (err) {
		if (err instanceof WebsiteSubmissionInputError) {
			return NextResponse.json({ error: err.message }, { status: err.status });
		}
		console.error("Submission error:", err);
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
