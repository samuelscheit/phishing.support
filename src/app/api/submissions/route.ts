import { NextRequest, NextResponse } from "next/server";
import { parseSubmissionFilters, SubmissionFilterError } from "@/lib/submissions/filters";
import { listSubmissionItems, SubmissionCursorError } from "@/lib/submissions/list";

/** `?status=running,reported` keeps those status chips; `?q=...` filters by URL, domain, email, brand, or ID. */
export async function GET(req: NextRequest) {
	try {
		const { searchParams } = req.nextUrl;
		const limit = searchParams.has("limit") ? Number(searchParams.get("limit")) : undefined;
		const status = searchParams.get("status");
		const query = searchParams.get("q");
		return NextResponse.json(await listSubmissionItems({
			cursor: searchParams.get("cursor"),
			limit: Number.isFinite(limit) ? limit : undefined,
			...(status === null ? {} : { filters: parseSubmissionFilters(status) }),
			...(query ? { query } : {}),
		}));
	} catch (err) {
		if (err instanceof SubmissionCursorError || err instanceof SubmissionFilterError) return NextResponse.json({ error: err.message }, { status: 400 });
		console.error("Failed to list submissions:", err);
		return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
	}
}
