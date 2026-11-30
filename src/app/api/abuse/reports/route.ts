import { NextRequest, NextResponse } from "next/server";

import { MAX_REQUEST_BYTES, validateAbuseReportRequest } from "@/lib/abuse/contracts";
import { OpenReportExistsError } from "@/lib/abuse/persistence/reports";
import { reportHref } from "@/lib/abuse/report_href";
import { AbuseInputError } from "@/lib/abuse/security/security";
import { AbuseRepository } from "@/lib/abuse/repository";
import { getReporterMetadata } from "@/lib/http/reporter_metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
	try {
		const length = Number(request.headers.get("content-length"));
		if (Number.isFinite(length) && length > MAX_REQUEST_BYTES) {
			return NextResponse.json({ error: "Request is too large." }, { status: 413 });
		}
		const body = Buffer.from(await request.arrayBuffer());
		if (body.byteLength > MAX_REQUEST_BYTES) return NextResponse.json({ error: "Request is too large." }, { status: 413 });
		let payload: unknown;
		try {
			payload = JSON.parse(body.toString("utf8"));
		} catch {
			return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
		}
		const validated = await validateAbuseReportRequest(payload);
		const reporter = await getReporterMetadata(request);
		const created = await AbuseRepository.createReport({ request: validated, reporter, refuseOpenTargets: true });
		const statusUrl = new URL(`/abuse-reporting/${encodeURIComponent(created.trackingToken)}`, request.url).toString();
		return NextResponse.json({ trackingToken: created.trackingToken, status: "accepted", statusUrl }, { status: created.created ? 202 : 200 });
	} catch (error) {
		// A target an open report names already: refused with that report's public page, where its progress and correspondence show.
		if (error instanceof OpenReportExistsError) {
			const existingReports = error.existing.map((report) => ({ target: report.target, reportUrl: new URL(reportHref(report), request.url).toString() }));
			return NextResponse.json({ error: `${error.message} Follow it at ${existingReports.map((report) => report.reportUrl).join(", ")}`, existingReports }, { status: 409 });
		}
		if (error instanceof AbuseInputError) return NextResponse.json({ error: error.message }, { status: error.status });
		console.error("Abuse report creation failed:", error);
		return NextResponse.json({ error: "The report could not be accepted." }, { status: 500 });
	}
}
