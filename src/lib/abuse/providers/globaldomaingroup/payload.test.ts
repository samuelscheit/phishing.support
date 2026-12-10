import { describe, expect, test } from "bun:test";

import { selectProviderEvidenceImageArtifact } from "../kit/evidence";
import { DESCRIPTION as description, PNG, pngArtifact as artifact } from "../kit/testing";
import { reportReferencesIn } from "../kit/report_reference";
import { GLOBAL_DOMAIN_GROUP_PROVIDER as PROVIDER } from "./definition";
import {
	buildGlobalDomainGroupSubmissionPayload,
	GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT,
	globalDomainGroupMaliciousFileName,
	globalDomainGroupOfficialWebsite,
	globalDomainGroupReportUrls,
	storedGlobalDomainGroupSubmissionPayload,
	type GlobalDomainGroupReportInput,
} from "./payload";

const REFERENCE = "PS-8fc84cc01019-R7";
const select = (artifacts: Parameters<typeof selectProviderEvidenceImageArtifact>[0]) => selectProviderEvidenceImageArtifact(artifacts, GLOBAL_DOMAIN_GROUP_EVIDENCE_CONTRACT);

function input(overrides: Partial<GlobalDomainGroupReportInput> = {}): GlobalDomainGroupReportInput {
	return {
		target: "login-example-phish.com",
		observedUrls: ["https://login-example-phish.com/signin", "https://login-example-phish.com/two", "https://other.example/x"],
		description,
		allegationCategory: "phishing",
		legalBrandUrl: "https://www.examplebank.com/",
		trackingId: REFERENCE,
		caseUrl: "https://phishing.support/submissions/377486973465530391",
		hostingLine: "Hosting IP address: 203.0.113.7 (login-example-phish.com resolved to 203.0.113.7).",
		observedAt: new Date("2026-12-08T09:43:00Z"),
		...overrides,
	};
}

describe("definition", () => {
	test("is pinned by a hash that covers the form's contract, for IANA 3956 and the abuse mailbox", () => {
		expect(PROVIDER).toMatchObject({ key: "globaldomaingroup", registrarIds: [3956], exactMailboxes: ["abuse@globaldomaingroup.com"] });
		expect(PROVIDER.contentHash).toMatch(/^[a-f0-9]{64}$/);
		expect(PROVIDER.submitUrl).toBe("https://www.globaldomaingroup.com/controller/report/abuse");
	});
});

describe("payload", () => {
	test("builds a phishing draft with reference, URLs, narrative, hosting, and case page", () => {
		const payload = buildGlobalDomainGroupSubmissionPayload(input())!;
		const { comments } = payload.report;
		expect(comments.startsWith(`Reference: ${REFERENCE}\n\nReported URLs:\n- https://login-example-phish.com/signin\n- https://login-example-phish.com/two\n\n`)).toBeTrue();
		expect(comments).not.toContain("other.example");
		expect(comments).toContain("A suspected phishing domain report is being submitted to Global Domain Group for login-example-phish.com.");
		expect(comments).toContain("Hosting IP address: 203.0.113.7");
		expect(comments.endsWith("Case details and screenshots: https://phishing.support/submissions/377486973465530391")).toBeTrue();
		expect(reportReferencesIn(comments)).toEqual([REFERENCE]);
		expect(payload).toMatchObject({
			adapter: "globaldomaingroup_report_v1",
			target: { host: "login-example-phish.com", domain: "login-example-phish.com" },
			report: {
				trackingId: REFERENCE,
				abuseKind: "phishing",
				abuseType: "2",
				domainPath: "https://login-example-phish.com/signin",
				officialWebsite: "https://www.examplebank.com/",
			},
			evidence: null,
		});
		expect(payload.report.dateOfMaliciousEncounter).toBeUndefined();
	});

	test("builds a malware draft with abuseType 8 and the malware-specific fields", () => {
		const payload = buildGlobalDomainGroupSubmissionPayload(input({
			target: "rovixo.pro",
			observedUrls: ["https://rovixo.pro/"],
			allegationCategory: "malware",
			legalBrandUrl: null,
			description: 'The page offers the file "RBXNOVA - Game Copier-1.4.102.zip" from https://rovixo.pro/downloads/app.zip: a malicious browser extension.',
		}))!;
		expect(payload.report).toMatchObject({
			abuseKind: "malware",
			abuseType: "8",
			domainPath: "https://rovixo.pro/",
			officialWebsite: "N/A",
			dateOfMaliciousEncounter: "2026-12-08",
			nameOfMaliciousFile: "RBXNOVA - Game Copier-1.4.102.zip",
			briefDescriptionOfTheIssue: "Suspected malware distribution hosted at rovixo.pro",
		});
		expect(payload.report.comments).toContain("A suspected malware distribution domain report is being submitted to Global Domain Group for rovixo.pro.");
		expect(storedGlobalDomainGroupSubmissionPayload(payload)).toEqual(payload);
	});

	test("extracts offered malware filename or falls back to N/A", () => {
		expect(globalDomainGroupMaliciousFileName('The page offers the file "stealer.zip" from https://evil.test/stealer.zip.')).toBe("stealer.zip");
		expect(globalDomainGroupMaliciousFileName("The page distributes a trojan.")).toBe("N/A");
	});

	test("handles subdomains, official website fallback, URL limits, and invalid inputs", () => {
		const sub = buildGlobalDomainGroupSubmissionPayload(input({ target: "sub.evil.example.com", observedUrls: ["https://sub.evil.example.com/login"] }))!;
		expect(sub.target).toEqual({ host: "sub.evil.example.com", domain: "example.com" });
		expect(globalDomainGroupOfficialWebsite(null)).toBe("N/A");
		expect(globalDomainGroupReportUrls("a.com", [])).toEqual(["https://a.com/"]);
		expect(buildGlobalDomainGroupSubmissionPayload(input({ target: "203.0.113.7" }))).toBeUndefined();
		expect(buildGlobalDomainGroupSubmissionPayload(input({ description: "" }))).toBeUndefined();
	});

	test("round-trips stored payloads and rejects tampered ones", () => {
		const evidence = select([artifact(9n)])!;
		const stored = JSON.parse(JSON.stringify(buildGlobalDomainGroupSubmissionPayload(input({ evidence }))!));
		expect(storedGlobalDomainGroupSubmissionPayload(stored)).toEqual(stored);
		expect(storedGlobalDomainGroupSubmissionPayload({ ...stored, report: { ...stored.report, abuseType: "8" } })).toBeUndefined();
		expect(storedGlobalDomainGroupSubmissionPayload({ ...stored, report: { ...stored.report, abuseKind: "malware", abuseType: "8" } })).toBeUndefined();
	});
});
