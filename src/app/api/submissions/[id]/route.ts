import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { getSubmissionDetails } from "@/lib/submissions/details";

function weakEtag(body: string): string {
	return `W/"${createHash("sha1").update(body).digest("base64url")}"`;
}

function etagMatches(header: string | null, etag: string): boolean {
	if (!header) return false;
	if (header.trim() === "*") return true;
	const normalize = (value: string) => value.trim().replace(/^W\//, "");
	const target = normalize(etag);
	return header.split(",").some((candidate) => normalize(candidate) === target);
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	try {
		const { id } = await params;
		const submission = await getSubmissionDetails(id);

		if (!submission) return NextResponse.json({ error: "Submission not found" }, { status: 404 });
		const body = JSON.stringify(submission);
		const etag = weakEtag(body);
		const headers = { ETag: etag, "Cache-Control": "no-cache" };
		if (etagMatches(request.headers.get("if-none-match"), etag)) {
			return new NextResponse(null, { status: 304, headers });
		}
		return new NextResponse(body, {
			status: 200,
			headers: { ...headers, "Content-Type": "application/json" },
		});
	} catch (err) {
		console.error("Failed to get submission:", err);
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
