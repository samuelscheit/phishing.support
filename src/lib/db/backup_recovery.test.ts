import { expect, test } from "bun:test";
import { rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { campaignFixtures, kit } from "../campaign/mail_testing";
import { CampaignRepository } from "../campaign/repository";
import { buildDossier } from "../referral/dossier";
import { MjpRepository } from "../referral/mjp/repository";
import { submitCampaignViaMjp } from "../referral/mjp/service";
import { sha256Hex } from "../util/hash";
import { createBackup, restoreBackup, verifyBackup } from "./backup";
import { blobDirectory } from "./blobs";
import { pruneOrphanBlobs } from "./compact_storage";
import { ArtifactsEntity } from "./entities/artifacts";
import { resetDatabaseForTesting } from "./index";
import { useTemporaryDatabase } from "./test_helpers";

const { fileName } = useTemporaryDatabase();

test("offline recovery rebuilds a dossier and reads all approved MJP PDFs after the original store is lost", async () => {
	const now = () => new Date("2026-12-01T10:00:00Z");
	const { reportedSite, memberOf, campaignOf } = campaignFixtures();
	for (const [id, host] of [[1n, "one.example.com"], [2n, "two.example.net"]] as const) {
		await reportedSite(id, host);
		await CampaignRepository.recordIndicators(memberOf(id), [kit("a".repeat(64))]);
	}
	const campaignId = await campaignOf(1n);
	const capture = Buffer.from("Content-Type: text/html\r\n\r\n<p>Archived page</p>");
	const artifactId = await ArtifactsEntity.saveBuffer({
		submissionId: 1n, name: "capture.mhtml", kind: "website_mhtml", archivedAt: now(), buffer: capture,
	});
	const queued = await submitCampaignViaMjp({
		campaignId, authorityId: "by-zcb", readerSafeId: "DE.TEST.RECIPIENT", kind: "complaint", queueIfOffline: true,
	}, {
		now,
		fetch: async () => { throw new Error("No outbound requests during a recovery drill"); },
		complainant: () => ({ name: "Test Sender", addressLines: ["Beispielstraße 1", "12345 München"] }),
		dossier: { lookupNetwork: {
			registered: async () => undefined, located: async () => undefined, resolve: async () => [], asns: async () => [],
		} },
	});
	expect(queued.status).toBe("queued");
	expect(queued.documents).toHaveLength(3);
	const before = await buildDossier(campaignId, { now });
	const archive = join(dirname(fileName), "archive");
	const restored = join(dirname(fileName), "restored");
	await createBackup(fileName, archive);
	await resetDatabaseForTesting();
	unlinkSync(fileName);
	rmSync(blobDirectory(fileName)!, { recursive: true });

	await verifyBackup(archive);
	await restoreBackup(archive, restored);
	process.env.DB_FILE_NAME = join(restored, "database.sqlite");
	expect((await pruneOrphanBlobs({ minAgeMs: 0 })).orphanBlobsRemoved).toBe(0);
	const after = await buildDossier(campaignId, { now });
	expect(after).toEqual(before);
	expect(after.sites).toHaveLength(2);
	expect(after.sites.flatMap((site) => site.evidence).map((file) => file.artifactId)).toContain(artifactId.toString());
	expect((await ArtifactsEntity.get(artifactId))?.blob).toEqual(capture);
	expect(await MjpRepository.getSubmission(BigInt(queued.id))).toMatchObject({ status: "queued", messageUuid: null });
	for (const document of queued.documents) {
		const pdf = await MjpRepository.readApprovedPdf(BigInt(queued.id), document.kind);
		expect(sha256Hex(pdf.bytes)).toBe(document.sha256);
	}
});
