import { and, asc, eq, inArray, ne } from "drizzle-orm";

import { getDb, type Transaction } from "../../db";
import { idList } from "../../db/ids";
import { readBlob } from "../../db/blobs";
import { abuseArtifacts, type AbuseArtifact, type AbuseArtifactRecord } from "../schema";
import { insertArtifact, type ArtifactValuesParams } from "./shared";
import { sha256Hex } from "../../util/hash";

/**
 * A filing lives only in the operator's approved document set. Generic report
 * reads feed public downloads, archives and mail, including their metadata.
 */
export const MJP_PDF_ARTIFACT = "mjp_filing_pdf";
const reportArtifact = ne(abuseArtifacts.kind, MJP_PDF_ARTIFACT);

/** The artifact with its bytes from the blob store. */
function withBlob(row: AbuseArtifactRecord): AbuseArtifact {
	return { ...row, blob: readBlob(row.sha256) };
}

export async function saveArtifact(params: ArtifactValuesParams): Promise<bigint> {
	const db = await getDb();
	return db.transaction((tx) => insertArtifact(tx, params), { behavior: "immediate" });
}

/** Save one immutable route-owned artifact, returning the existing occurrence on replay. */
export async function saveRouteArtifactOnce(params: ArtifactValuesParams & { routeId: bigint }): Promise<bigint> {
	const db = await getDb();
	return db.transaction((tx) => saveRouteArtifactOnceInTransaction(tx, params), { behavior: "immediate" });
}

export function saveRouteArtifactOnceInTransaction(tx: Transaction, params: ArtifactValuesParams & { routeId: bigint }): bigint {
	const existing = tx
		.select({ id: abuseArtifacts.id, sha256: abuseArtifacts.sha256 })
		.from(abuseArtifacts)
		.where(and(
			eq(abuseArtifacts.reportId, params.reportId),
			eq(abuseArtifacts.routeId, params.routeId),
			eq(abuseArtifacts.kind, params.kind),
			eq(abuseArtifacts.name, params.name),
		))
		.get();
	if (existing) {
		if (existing.sha256 !== sha256Hex(params.buffer)) throw new Error("Route artifact replay does not match the immutable stored evidence.");
		return existing.id;
	}
	return insertArtifact(tx, params);
}

export async function listArtifacts(reportId: bigint, kinds?: string[]): Promise<AbuseArtifact[]> {
	const db = await getDb();
	const where = kinds?.length ? and(eq(abuseArtifacts.reportId, reportId), inArray(abuseArtifacts.kind, kinds)) : eq(abuseArtifacts.reportId, reportId);
	return db.select().from(abuseArtifacts).where(and(reportArtifact, where)).orderBy(asc(abuseArtifacts.createdAt), asc(abuseArtifacts.id)).all().map(withBlob);
}

export async function listRouteArtifacts(routeId: bigint, kinds?: string[]): Promise<AbuseArtifact[]> {
	const db = await getDb();
	const where = kinds?.length
		? and(eq(abuseArtifacts.routeId, routeId), inArray(abuseArtifacts.kind, kinds))
		: eq(abuseArtifacts.routeId, routeId);
	return db.select().from(abuseArtifacts).where(and(reportArtifact, where)).orderBy(asc(abuseArtifacts.createdAt), asc(abuseArtifacts.id)).all().map(withBlob);
}

/** Artifact listing for read models; never loads the stored bytes. */
export async function listArtifactMetadata(reportId: bigint | readonly bigint[]) {
	const db = await getDb();
	return db
		.select({
			id: abuseArtifacts.id,
			reportId: abuseArtifacts.reportId,
			routeId: abuseArtifacts.routeId,
			runId: abuseArtifacts.runId,
			name: abuseArtifacts.name,
			kind: abuseArtifacts.kind,
			mimeType: abuseArtifacts.mimeType,
			size: abuseArtifacts.size,
			sha256: abuseArtifacts.sha256,
			createdAt: abuseArtifacts.createdAt,
		})
		.from(abuseArtifacts)
		.where(and(reportArtifact, inArray(abuseArtifacts.reportId, idList(reportId))))
		.orderBy(asc(abuseArtifacts.createdAt), asc(abuseArtifacts.id))
		.all();
}

export async function getArtifact(reportId: bigint, artifactId: bigint): Promise<AbuseArtifact | undefined> {
	const db = await getDb();
	const row = db.select().from(abuseArtifacts).where(and(reportArtifact, eq(abuseArtifacts.reportId, reportId), eq(abuseArtifacts.id, artifactId))).get();
	return row ? withBlob(row) : undefined;
}
