import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import type { OwnershipEvidence } from "../../website/analysis/ownership_decision";
import { jobs } from "../schema";
import { reportConfirmedWebsiteAbuse } from "../submission_reports";
import { retractSubmission } from "../retraction/retract";
import { AT, providers } from "../retraction/test_helpers";
import { recordingSend } from "../host_move/report.fixtures";
import { checkBrandOwnership, holdOwnership } from "./ownership";

useTemporaryDatabase();

const HELD_URL = "https://held-signin.example/login";
const HELD_EVIDENCE: OwnershipEvidence = {
	urls: [HELD_URL],
	route: 0,
	step: 1,
	assessment: {
		finding: "phishing",
		phishingBasis: "credential_theft",
		evidenceQuote: "Sign in to Example",
		ownershipCheck: "unavailable",
		impersonatedBrand: { name: "Example", officialUrl: "https://example.org/" },
	},
	analysisText: "Sign in to Example.",
};

async function ownershipJobs() {
	return (await getDb()).select().from(jobs).where(eq(jobs.jobType, "check_brand_ownership")).orderBy(jobs.id).all();
}

describe("ownership decision settling on partially retracted cases", () => {
	test("clearing a held sign-in after partially retracting the only reported site keeps submissions.reportedAs null", async () => {
		const id = 41001n;
		await SubmissionsEntity.create({
			id,
			kind: "website",
			dedupeKey: "website-trylevo-plus-held",
			status: "reported",
			siteGroup: "trylevo.app",
			data: {
				kind: "website",
				website: {
					url: "https://trylevo.app/",
					routes: [{
						hops: [
							{ index: 0, url: "https://trylevo.app/", hostname: "trylevo.app", status: 200, contentCaptured: true },
							{ index: 1, url: HELD_URL, hostname: "held-signin.example", status: 200, contentCaptured: true },
						],
						analyzedHopIndex: 0,
						siteAssessments: [
							{ hopIndex: 0, judgedHopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to Levo" },
							{ hopIndex: 1, judgedHopIndex: 1, finding: "insufficient_evidence", ownershipCheck: "unavailable" },
						],
					}],
				},
			},
		});
		await reportConfirmedWebsiteAbuse({
			submissionId: id,
			urls: ["https://trylevo.app/"],
			analysisText: "Phishing at trylevo.app.",
			reporter: {},
			finding: { finding: "phishing", phishingBasis: "credential_theft" },
		});
		await holdOwnership(id, [HELD_EVIDENCE], false);

		// Partially retract trylevo.app: reportedAs becomes null.
		await retractSubmission(
			{ submissionId: id, reason: "trylevo.app belongs to Levo.", sites: ["trylevo.app"] },
			{ send: recordingSend().send, providerFor: providers().providerFor, now: () => AT },
		);
		expect((await SubmissionsEntity.get(id))!.reportedAs).toBeNull();

		// Clear held-signin.example as benign via checkBrandOwnership.
		const [job] = await ownershipJobs();
		await checkBrandOwnership(job!, { check: async () => ({ signal: "backlink", evidence: "https://example.org/ links to it" }) });

		expect((await SubmissionsEntity.get(id))!.reportedAs).toBeNull();
		const tiles = await SubmissionsEntity.listTiles({ limit: 10, statuses: ["reported"] });
		expect(tiles.find((tile) => tile.id === id)?.reportedAs).toBeNull();
	});

	test("clearing a held sign-in while another unretracted phishing site stands keeps submissions.reportedAs as phishing", async () => {
		const id = 41002n;
		await SubmissionsEntity.create({
			id,
			kind: "website",
			dedupeKey: "website-standing-plus-held",
			status: "reported",
			siteGroup: "standing-kit.example",
			data: {
				kind: "website",
				website: {
					url: "https://standing-kit.example/",
					routes: [{
						hops: [
							{ index: 0, url: "https://standing-kit.example/", hostname: "standing-kit.example", status: 200, contentCaptured: true },
							{ index: 1, url: HELD_URL, hostname: "held-signin.example", status: 200, contentCaptured: true },
						],
						analyzedHopIndex: 0,
						siteAssessments: [
							{ hopIndex: 0, judgedHopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in to Levo" },
							{ hopIndex: 1, judgedHopIndex: 1, finding: "insufficient_evidence", ownershipCheck: "unavailable" },
						],
					}],
				},
			},
		});
		await holdOwnership(id, [HELD_EVIDENCE], false);
		const [job] = await ownershipJobs();
		await checkBrandOwnership(job!, { check: async () => ({ signal: "backlink", evidence: "https://example.org/ links to it" }) });

		expect((await SubmissionsEntity.get(id))!.reportedAs).toBe("phishing");
		const tiles = await SubmissionsEntity.listTiles({ limit: 10, statuses: ["reported"] });
		expect(tiles.find((tile) => tile.id === id)?.reportedAs).toBe("phishing");
	});
});
