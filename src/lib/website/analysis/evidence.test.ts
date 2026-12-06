import { afterEach, describe, expect, test } from "bun:test";

import { ArtifactsEntity } from "../../db/entities/artifacts";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { createExfiltrationCanaries } from "../../exfiltration/canaries";
import { navigationHop } from "../test_helpers";
import { saveVisitEvidence } from "./evidence";

useTemporaryDatabase();

const ENV_KEYS = [
	"FABRIC_API_URL",
	"FABRIC_PROJECT",
	"FABRIC_PHISHING_EGRESS_POLICY_REF",
	"FABRIC_REPORTING_EGRESS_POLICY_REF",
	"FABRIC_RESIDENTIAL_EGRESS_POLICY_REF",
] as const;

const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
	for (const key of ENV_KEYS) {
		const original = savedEnv.get(key);
		if (original === undefined) delete process.env[key];
		else process.env[key] = original;
	}
	savedEnv.clear();
});

function setFabricEnv() {
	for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
	process.env.FABRIC_API_URL = "http://127.0.0.1:4100/v1";
	process.env.FABRIC_PROJECT = "project_phishing";
	process.env.FABRIC_PHISHING_EGRESS_POLICY_REF = "egress_tor@1";
	process.env.FABRIC_REPORTING_EGRESS_POLICY_REF = "egress_direct@1";
	process.env.FABRIC_RESIDENTIAL_EGRESS_POLICY_REF = "egress_residential@1";
}

describe("saveVisitEvidence", () => {
	test("records the visit's actual egress policy instead of hardcoding Tor", async () => {
		setFabricEnv();
		const submissionId = 9001n;
		const url = "https://lure.example/";
		await SubmissionsEntity.create({
			id: submissionId,
			kind: "website",
			data: { kind: "website", website: { url } },
			dedupeKey: "website-evidence-egress",
			status: "running",
			source: url,
		});
		const canaries = createExfiltrationCanaries();
		await saveVisitEvidence({
			submissionId,
			route: 0,
			url,
			egress: "residential",
			recording: {
				startedAt: new Date("2026-12-02T17:45:00Z"),
				steps: [],
				requests: [],
				downloads: [],
				downloadFailures: [],
				clipboardWrites: [],
				agent: { outcome: "completed", actions: [] },
			},
			pages: [{
				archive: {
					requestedUrl: url,
					url,
					hostname: "lure.example",
					navigationHops: [navigationHop(0, url, { contentCaptured: true })],
					archivedAt: new Date("2026-12-02T17:45:00Z"),
					mhtml: Buffer.from(""),
					html: Buffer.from("<html></html>"),
					text: Buffer.from(""),
				},
				shownFrom: new Date("2026-12-02T17:45:00Z"),
				requests: [],
				downloads: [],
				dataSent: [],
				clipboardWrites: [],
			}],
			canaries,
			dependencies: { timestampEvidence: async () => undefined },
		});

		const artifacts = await ArtifactsEntity.listForSubmission(submissionId);
		const protocol = artifacts.find((a) => a.name === "visit-protocol.txt");
		const record = artifacts.find((a) => a.name === "visit-record.json");
		expect(protocol).toBeDefined();
		expect(record).toBeDefined();
		const protocolText = (await ArtifactsEntity.get(protocol!.id))!.blob.toString("utf8");
		const recordJson = JSON.parse((await ArtifactsEntity.get(record!.id))!.blob.toString("utf8"));
		expect(protocolText).toContain("egress_residential@1");
		expect(protocolText).not.toContain("egress_tor@1");
		expect(recordJson.environment.egress).toBe("Browser Fabric egress policy egress_residential@1");
	});

	test("records the pinned exit country for country-pinned Tor visits", async () => {
		setFabricEnv();
		const submissionId = 9002n;
		const url = "https://lure.example/";
		await SubmissionsEntity.create({
			id: submissionId,
			kind: "website",
			data: { kind: "website", website: { url } },
			dedupeKey: "website-evidence-egress-tor-pl",
			status: "running",
			source: url,
		});
		const canaries = createExfiltrationCanaries();
		await saveVisitEvidence({
			submissionId,
			route: 1,
			url,
			egress: "phishing",
			egressCountry: "PL",
			recording: {
				startedAt: new Date("2026-12-02T17:45:00Z"),
				steps: [],
				requests: [],
				downloads: [],
				downloadFailures: [],
				clipboardWrites: [],
				agent: { outcome: "completed", actions: [] },
			},
			pages: [{
				archive: {
					requestedUrl: url,
					url,
					hostname: "lure.example",
					navigationHops: [navigationHop(0, url, { contentCaptured: true })],
					archivedAt: new Date("2026-12-02T17:45:00Z"),
					mhtml: Buffer.from(""),
					html: Buffer.from("<html></html>"),
					text: Buffer.from(""),
				},
				shownFrom: new Date("2026-12-02T17:45:00Z"),
				requests: [],
				downloads: [],
				dataSent: [],
				clipboardWrites: [],
			}],
			canaries,
			dependencies: { timestampEvidence: async () => undefined },
		});

		const artifacts = await ArtifactsEntity.listForSubmission(submissionId);
		const protocol = artifacts.find((a) => a.name === "route2-visit-protocol.txt");
		const record = artifacts.find((a) => a.name === "route2-visit-record.json");
		expect(protocol).toBeDefined();
		expect(record).toBeDefined();
		const protocolText = (await ArtifactsEntity.get(protocol!.id))!.blob.toString("utf8");
		const recordJson = JSON.parse((await ArtifactsEntity.get(record!.id))!.blob.toString("utf8"));
		expect(protocolText).toContain("egress_tor@1 (exit country PL)");
		expect(recordJson.environment.egress).toBe("Browser Fabric egress policy egress_tor@1 (exit country PL)");
	});
});
