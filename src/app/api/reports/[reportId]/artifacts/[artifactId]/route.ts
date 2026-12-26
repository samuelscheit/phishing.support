import { and, eq } from "drizzle-orm";

import { AbuseRepository } from "@/lib/abuse/repository";
import { abuseMailMessages } from "@/lib/abuse/schema";
import { getDb } from "@/lib/db";
import { artifactResponse } from "@/lib/http/artifact_response";
import { publicArtifactName } from "@/lib/submissions/abuse_details";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const REDACTED_OUTBOUND_HEADERS = /^(?:reply-to|message-id|x-abuse-report-correlation)\s*:/i;
const THREAD_REFERENCE_HEADERS = /^(?:in-reply-to|references)\s*:/i;
const HAS_INTERNAL_MESSAGE_ID = /<abuse-[0-9a-f]{16,}@[^>\s]+>/i;
const INTERNAL_MESSAGE_ID_GLOBAL = /<abuse-[0-9a-f]{16,}@[^>\s]+>/gi;

/**
 * Strip internal mail correlation headers from a served outbound RFC 822
 * message without modifying the body bytes after the header separator.
 */
function redactOutboundMimeHeaders(blob: Buffer): Buffer {
	const raw = blob.toString("latin1");
	if (/^\r?\n/.test(raw)) return blob;

	const boundary = /(\r?\n)(\r?\n)/.exec(raw);
	const headerEnd = boundary ? boundary.index + boundary[1]!.length : raw.length;
	const headerText = raw.slice(0, headerEnd);
	const restBytes = blob.subarray(headerEnd);

	const lines = headerText.match(/[^\r\n]*(?:\r?\n|$)/g)?.filter(Boolean) ?? [];
	const fields: string[][] = [];
	for (const line of lines) {
		if (/^[ \t]/.test(line) && fields.length > 0) {
			fields[fields.length - 1]!.push(line);
		} else {
			fields.push([line]);
		}
	}

	const kept: string[] = [];
	for (const fieldLines of fields) {
		const firstLine = fieldLines[0]!;
		if (REDACTED_OUTBOUND_HEADERS.test(firstLine)) continue;
		if (THREAD_REFERENCE_HEADERS.test(firstLine)) {
			const joined = fieldLines.join("");
			if (HAS_INTERNAL_MESSAGE_ID.test(joined)) {
				const eol = /\r?\n$/.exec(joined)?.[0] ?? "";
				const colon = joined.indexOf(":");
				const headerName = joined.slice(0, colon);
				const unfoldedValue = joined.slice(colon + 1).replace(/\r?\n[ \t]+/g, " ");
				const cleaned = unfoldedValue.replace(INTERNAL_MESSAGE_ID_GLOBAL, "").replace(/\s+/g, " ").trim();
				if (cleaned) kept.push(`${headerName}: ${cleaned}${eol}`);
				continue;
			}
		}
		kept.push(...fieldLines);
	}

	return Buffer.concat([Buffer.from(kept.join(""), "latin1"), restBytes]);
}

/**
 * Serve one artifact of a report (sent reports, provider replies, evidence).
 * Every report and its correspondence is public; an artifact is served only
 * under the report that owns it. Outbound raw MIME is served only once sent
 * and with internal correlation tokens stripped.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ reportId: string; artifactId: string }> }) {
	const { reportId, artifactId } = await params;
	if (!/^\d{1,20}$/.test(reportId) || !/^\d{1,20}$/.test(artifactId)) return new Response("Not found", { status: 404 });
	const parsedReportId = BigInt(reportId);
	const artifact = await AbuseRepository.getArtifact(parsedReportId, BigInt(artifactId));
	if (!artifact) return new Response("Not found", { status: 404 });
	if (artifact.kind === "outbound_mail_mime") {
		const db = await getDb();
		const sentOwner = db
			.select({ id: abuseMailMessages.id })
			.from(abuseMailMessages)
			.where(and(
				eq(abuseMailMessages.reportId, parsedReportId),
				eq(abuseMailMessages.rawArtifactId, artifact.id),
				eq(abuseMailMessages.direction, "outbound"),
				eq(abuseMailMessages.status, "sent"),
			))
			.get();
		if (!sentOwner) return new Response("Not found", { status: 404 });
		return artifactResponse(
			{ ...artifact, name: publicArtifactName(artifact), blob: redactOutboundMimeHeaders(artifact.blob) },
			{ access: "private" },
		);
	}
	return artifactResponse(artifact, { access: "public" });
}
