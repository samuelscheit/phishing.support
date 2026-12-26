import { contentDisposition } from "@/lib/http/artifact_response";
import { operatorHandler, parseId } from "@/lib/http/operator_handler";
import { MjpRepository } from "@/lib/referral/mjp/repository";
import { readDocument } from "@/lib/referral/mjp/documents";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A review and its sent record point to the identical operator-only document. GET never rebuilds a dossier. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string; kind: string }> }) {
	return operatorHandler(request, async () => {
		const { id, kind } = await params;
		const url = new URL(request.url);
		const campaignId = parseId(id);
		const submissionId = parseId(url.searchParams.get("submissionId") ?? "");
		if (campaignId === undefined || submissionId === undefined ||
			(kind !== "complaint" && kind !== "sites_indicators" && kind !== "providers_preservation")) {
			return Response.json({ error: "Invalid campaign, filing or PDF type." }, { status: 400 });
		}
		const row = await MjpRepository.getSubmission(submissionId);
		if (!row || row.campaignId !== campaignId || !row.approvedFiling) return new Response("Not found", { status: 404 });
		const pdf = await readDocument(row, kind);
		return new Response(Buffer.from(pdf.bytes), {
			headers: {
				"content-type": pdf.mimeType,
				"content-disposition": contentDisposition(url.searchParams.get("download") === "1" ? "attachment" : "inline", pdf.fileName),
				"cache-control": "private, no-store",
				"x-content-type-options": "nosniff",
			},
		});
	});
}
