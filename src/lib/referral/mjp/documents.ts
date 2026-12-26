import { and, eq, inArray, isNull, lte } from "drizzle-orm";

import { MJP_PDF_ARTIFACT } from "../../abuse/persistence/artifacts";
import { OperatorActionError } from "../../abuse/approval/operator_error";
import { insertArtifact } from "../../abuse/persistence/shared";
import { abuseArtifacts } from "../../abuse/schema";
import { getDb, type DbExecutor } from "../../db";
import { readBlob } from "../../db/blobs";
import { DAY_MS } from "../../util/date_time";
import { hashStableJson, sha256Hex } from "../../util/hash";
import type { GeneratedMjpPdf, MjpPdfKind } from "../pdf/types";
import { mjpSubmissions, type ApprovedFiling, type MjpSubmission } from "./schema";
import { assertFilingSelection, type CaseReferenceSource } from "../filing";

export class FilingReviewRequired extends OperatorActionError {}

export type PreparedDocuments = {
	subject: string;
	caseReference: string | null;
	caseReferenceSource?: CaseReferenceSource;
	reportId: bigint;
	parentFiling?: string;
	pdfs: GeneratedMjpPdf[];
	sites: ApprovedFiling["sites"];
};

type FilingIdentity = Pick<MjpSubmission, "authorityId" | "readerSafeId" | "subject" | "caseReference" | "kind">;
function identity(row: FilingIdentity) {
	return { authorityId: row.authorityId, readerSafeId: row.readerSafeId ?? "", subject: row.subject, caseReference: row.caseReference, kind: row.kind };
}

/** A filing and its references become visible together. The normal artifact store owns blob retention. */
export function storeDocuments(tx: DbExecutor, row: FilingIdentity, source: PreparedDocuments): ApprovedFiling {
	const documents = source.pdfs.map(({ kind, fileName, mimeType, bytes, sha256 }) => {
		if (sha256 !== sha256Hex(bytes)) throw new FilingReviewRequired("The generated PDF hash did not match.");
		const artifactId = insertArtifact(tx, { reportId: source.reportId, name: fileName, kind: MJP_PDF_ARTIFACT, mimeType, buffer: Buffer.from(bytes) });
		return { kind, fileName, sha256, artifactId: artifactId.toString() };
	});
	const manifest = {
		...identity(row),
		parentFiling: source.parentFiling,
		...(source.caseReferenceSource ? { caseReferenceSource: source.caseReferenceSource } : {}),
		reportId: source.reportId.toString(),
		sites: source.sites,
		documents,
	};
	return { ...manifest, sha256: hashStableJson(manifest) };
}

export function verifiedManifest(row: MjpSubmission): ApprovedFiling {
	if (!row.approvedFiling) throw new FilingReviewRequired("No approved document snapshot. Prepare and approve a new filing.");
	const { sha256, ...manifest } = row.approvedFiling;
	if (sha256 !== hashStableJson(manifest) || manifest.documents.length !== 3 ||
		new Set(manifest.documents.map((doc) => doc.kind)).size !== 3) {
		throw new FilingReviewRequired("The approved filing manifest has changed. Review the documents again.");
	}
	return row.approvedFiling;
}

export function assertCurrentFiling(db: DbExecutor, row: MjpSubmission): ApprovedFiling {
	const filing = verifiedManifest(row);
	if (hashStableJson(identity(row)) !== hashStableJson(identity(filing))) {
		throw new FilingReviewRequired("The recipient, subject or case reference has changed. Review the filing again.");
	}
	assertFilingSelection(db, {
		...row,
		sites: filing.sites,
		parentFiling: filing.parentFiling,
		caseReference: filing.caseReference,
		caseReferenceSource: filing.caseReferenceSource,
	}, { channel: "mjp", id: row.id });
	return filing;
}

/** Read the same bytes for the operator and the dispatcher. Any mismatch stops the entire filing before upload. */
export async function readDocument(row: MjpSubmission, kind: MjpPdfKind): Promise<GeneratedMjpPdf> {
	const filing = verifiedManifest(row);
	const document = filing.documents.find((entry) => entry.kind === kind);
	if (!document) throw new FilingReviewRequired("There is no approved document of this kind.");
	const db = await getDb();
	const artifact = db.select().from(abuseArtifacts).where(and(
		eq(abuseArtifacts.id, BigInt(document.artifactId)),
		eq(abuseArtifacts.reportId, BigInt(filing.reportId)),
		eq(abuseArtifacts.kind, MJP_PDF_ARTIFACT),
	)).get();
	const invalid = () => new FilingReviewRequired(`The approved PDF ${document.fileName} is missing or damaged. Review the filing again.`);
	if (!artifact || artifact.sha256 !== document.sha256 || artifact.name !== document.fileName) throw invalid();
	let bytes: Buffer;
	try {
		bytes = readBlob(document.sha256);
	} catch {
		throw invalid();
	}
	if (bytes.byteLength !== artifact.size || sha256Hex(bytes) !== document.sha256) throw invalid();
	return { bytes, kind, mimeType: "application/pdf", fileName: document.fileName, sha256: document.sha256 };
}

export const REVIEW_LIFETIME_MS = 7 * DAY_MS;

/** Only previews expire. The normal orphan sweep later reclaims any bytes with no other references. */
export async function expireUnapprovedReviews(now: Date): Promise<void> {
	const db = await getDb();
	const stale = and(
		eq(mjpSubmissions.status, "prepared"), isNull(mjpSubmissions.messageUuid),
		lte(mjpSubmissions.createdAt, new Date(now.getTime() - REVIEW_LIFETIME_MS)),
	);
	const ids = db.select({ id: mjpSubmissions.id }).from(mjpSubmissions).where(stale).limit(32).all().map(({ id }) => id);
	if (!ids.length) return;
	db.transaction((tx) => {
		const expired = tx.delete(mjpSubmissions).where(and(stale, inArray(mjpSubmissions.id, ids))).returning().all();
		for (const review of expired) {
			const filing = verifiedManifest(review);
			tx.delete(abuseArtifacts).where(and(
				eq(abuseArtifacts.kind, MJP_PDF_ARTIFACT), eq(abuseArtifacts.reportId, BigInt(filing.reportId)),
				inArray(abuseArtifacts.id, filing.documents.map((doc) => BigInt(doc.artifactId))),
			)).run();
		}
	}, { behavior: "immediate" });
}
