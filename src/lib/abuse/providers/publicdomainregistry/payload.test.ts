import { describe, expect, test } from "bun:test";

import type { WebsiteAccessStep } from "../../../website/types";
import { selectProviderEvidenceImageArtifact } from "../kit/evidence";
import { DESCRIPTION as description, PNG, pngArtifact as artifact } from "../kit/testing";
import { reportReferencesIn } from "../kit/report_reference";
import { PUBLIC_DOMAIN_REGISTRY_PROVIDER as PROVIDER } from "./definition";
import {
	buildPublicDomainRegistrySubmissionPayload,
	publicDomainRegistryReportUrls,
	PUBLIC_DOMAIN_REGISTRY_EVIDENCE_CONTRACT,
	storedPublicDomainRegistrySubmissionPayload,
	type PublicDomainRegistryReportInput,
} from "./payload";

const REFERENCE = "PS-8fc84cc01019-R7";
const select = (artifacts: Parameters<typeof selectProviderEvidenceImageArtifact>[0]) => selectProviderEvidenceImageArtifact(artifacts, PUBLIC_DOMAIN_REGISTRY_EVIDENCE_CONTRACT);

function doorwaySteps(pageUrl: string, value: string): WebsiteAccessStep[] {
	return [
		{ actor: "agent", pageUrl, action: "type", field: "Email or phone", value, at: "2026-12-14T07:44:55.000Z" },
		{ actor: "agent", pageUrl, action: "click", field: "Next", at: "2026-12-14T07:44:58.000Z" },
	];
}

function input(overrides: Partial<PublicDomainRegistryReportInput> = {}): PublicDomainRegistryReportInput {
	return {
		target: "login-example-phish.com",
		observedUrls: ["https://login-example-phish.com/signin", "https://other.example/x"],
		description,
		allegationCategory: "phishing",
		legalBrandUrl: "https://www.examplebank.com/",
		trackingId: REFERENCE,
		caseUrl: "https://phishing.support/submissions/377486973465530391",
		hostingLine: "Hosting IP address: 203.0.113.7 (login-example-phish.com resolved to 203.0.113.7).",
		...overrides,
	};
}

describe("definition", () => {
	test("is pinned by a hash that covers the form's contract", () => {
		expect(PROVIDER.key).toBe("publicdomainregistry");
		expect(PROVIDER.contentHash).toMatch(/^[a-f0-9]{64}$/);
		expect(PROVIDER.exactMailboxes).toEqual(["abuse-contact@publicdomainregistry.com", "abuse@publicdomainregistry.com"]);
		expect(PROVIDER.feedbackUrl).toContain(`/contact-forms/${PROVIDER.formId}/feedback`);
	});
});

describe("complaint", () => {
	test("leads with the reference, lists the domain's URLs, then narrative, hosting and case page", () => {
		const payload = buildPublicDomainRegistrySubmissionPayload(input())!;
		const complaint = payload.report.complaint;
		expect(complaint.startsWith(`Reference: ${REFERENCE}\n\nReported URLs:\n- https://login-example-phish.com/signin\n\n`)).toBeTrue();
		expect(complaint).not.toContain("other.example");
		expect(complaint).toContain("A suspected phishing domain report is being submitted to PublicDomainRegistry for login-example-phish.com.");
		expect(complaint).toContain("Impersonated brand: https://www.examplebank.com/");
		expect(complaint).toContain("Hosting IP address: 203.0.113.7");
		expect(complaint.endsWith("Case details and screenshots: https://phishing.support/submissions/377486973465530391")).toBeTrue();
		expect(complaint.length).toBeLessThanOrEqual(2_000);
		expect(reportReferencesIn(complaint)).toEqual([REFERENCE]);
		expect(payload).toMatchObject({ adapter: "publicdomainregistry_report_v1", target: { domain: "login-example-phish.com" }, report: { trackingId: REFERENCE }, evidence: null });
	});

	test("never exceeds 2000 characters, whatever the parts are", () => {
		const longPath = "a".repeat(450);
		const urls = Array.from({ length: 12 }, (_, index) => `https://login-example-phish.com/${longPath}${index}`);
		const payload = buildPublicDomainRegistrySubmissionPayload(input({ observedUrls: urls, hostingLine: "H".repeat(3_000), description: `${description} ${"More evidence. ".repeat(400)}` }))!;
		expect(payload.report.complaint.length).toBeLessThanOrEqual(2_000);
		expect(payload.report.complaint).toContain("Case details and screenshots:");
		const listed = payload.report.complaint.split("\n").filter((line) => line.startsWith("- https://"));
		expect(listed.length).toBe(1);
		expect(payload.report.complaint).toContain("Please investigate");
	});

	test("URLs: the first that fit, deduplicated; the domain's root when none is observed", () => {
		expect(publicDomainRegistryReportUrls("a.com", ["https://a.com/x", "https://a.com/x", "https://b.com/", "not a url"])).toEqual(["https://a.com/x"]);
		expect(publicDomainRegistryReportUrls("a.com", [])).toEqual(["https://a.com/"]);
		expect(publicDomainRegistryReportUrls("a.com", Array.from({ length: 30 }, (_, index) => `https://a.com/${index}`))).toHaveLength(10);
		expect(publicDomainRegistryReportUrls("a.com", ["https://a.com/has space", `https://a.com/${"x".repeat(600)}`])).toEqual(["https://a.com/has%20space"]);
	});

	test("a malware report keeps its own wording", () => {
		const payload = buildPublicDomainRegistrySubmissionPayload(input({ allegationCategory: "malware", legalBrandUrl: null, description: "The page serves a payload: sha256 abc, detected as a stealer." }))!;
		expect(payload.report.complaint).toContain("A suspected malware distribution domain report");
		expect(payload.report.complaint).not.toContain("Impersonated brand");
	});

	test("nothing is drafted for a non-domain target, a bad reference, or an empty description", () => {
		expect(buildPublicDomainRegistrySubmissionPayload(input({ target: "203.0.113.7" }))).toBeUndefined();
		expect(buildPublicDomainRegistrySubmissionPayload(input({ target: "not a host" }))).toBeUndefined();
		expect(buildPublicDomainRegistrySubmissionPayload(input({ trackingId: "PS-1" }))).toBeUndefined();
		expect(buildPublicDomainRegistrySubmissionPayload(input({ description: "" }))).toBeUndefined();
	});

	test("surfaces a direct-visit gate warning and readable reproduction steps immediately after Reported URLs for doorway-gated endpoints", () => {
		const payload = buildPublicDomainRegistrySubmissionPayload(input({
			target: "gold.bigelephant009.com",
			observedUrls: ["https://gold.bigelephant009.com/e"],
			accessGate: {
				entryUrl: "https://jluxecspa.com/invite.html",
				entryStep: true,
				bareVisit: { url: "https://gold.bigelephant009.com/e", reachedUrl: "https://gold.bigelephant009.com/e", status: 404, checkedAt: "2026-12-14T07:45:00.000Z" },
			},
			accessSteps: doorwaySteps("https://jluxecspa.com/invite.html", "probe.63e8bef0@probe-canary.invalid"),
		}))!;
		const complaint = payload.report.complaint;
		expect(complaint.length).toBeLessThanOrEqual(2_000);
		expect(complaint).toContain(
			"Reported URLs:\n- https://gold.bigelephant009.com/e\n\nNote: Opening https://gold.bigelephant009.com/e directly returns HTTP 404 instead of showing the reported page; follow https://jluxecspa.com/invite.html first.\nHow to reach the content",
		);
		expect(complaint.indexOf("Note: Opening https://gold.bigelephant009.com/e")).toBeLessThan(complaint.indexOf("A suspected phishing domain report"));
		expect(complaint).toContain("\n1. Open https://jluxecspa.com/invite.html\n2. In \"Email or phone\" enter \"probe.63e8bef0@probe-canary.invalid\"\n3. Click \"Next\"");

		// Even without a stored accessGate, cross-site accessSteps infer the doorway warning.
		const inferred = buildPublicDomainRegistrySubmissionPayload(input({
			target: "just.water-wares.com",
			observedUrls: ["https://just.water-wares.com/e"],
			accessSteps: doorwaySteps("https://saribasambiental.com.br/active/", "probe.839fb515@probe-canary.invalid"),
		}))!;
		expect(inferred.report.complaint).toContain(
			"Note: https://just.water-wares.com/e is reached via https://saribasambiental.com.br/active/ on another site and may not render when opened directly.",
		);
	});
});

describe("screenshot", () => {
	test("the first intact png/jpeg within 5 MB is selected; others are skipped", () => {
		const oversized = Buffer.concat([PNG, Buffer.alloc(5_000_001)]);
		expect(select([artifact(1n, oversized), artifact(2n, Buffer.from("nope")), artifact(3n, PNG, "application/pdf"), artifact(4n)])?.artifactId).toBe("4");
		expect(select([])).toBeUndefined();
	});
});

describe("stored payload", () => {
	const evidence = select([artifact(9n)])!;
	const stored = () => JSON.parse(JSON.stringify(buildPublicDomainRegistrySubmissionPayload(input({ evidence }))!)) as Record<string, any>;

	test("round-trips exactly, with or without a screenshot", () => {
		const withShot = stored();
		expect(storedPublicDomainRegistrySubmissionPayload(withShot)).toEqual(withShot as never);
		expect(withShot.evidence.filename).toMatch(/^publicdomainregistry_report_9_[a-f0-9]{12}\.png$/);
		const without = JSON.parse(JSON.stringify(buildPublicDomainRegistrySubmissionPayload(input())!));
		expect(storedPublicDomainRegistrySubmissionPayload(without)).toEqual(without);
	});

	test("anything else is refused", () => {
		const mutations: Array<[string, (payload: Record<string, any>) => void]> = [
			["domain not normalized", (payload) => { payload.target.domain = "Login-Example-Phish.com"; }],
			["ip domain", (payload) => { payload.target.domain = "203.0.113.7"; }],
			["tracking id", (payload) => { payload.report.trackingId = "PS-xyz-R1"; }],
			["complaint not led by the reference", (payload) => { payload.report.complaint = `Reference: PS-8fc84cc01019-R8\n\n${payload.report.complaint}`; }],
			["complaint empty", (payload) => { payload.report.complaint = ""; }],
			["complaint too long", (payload) => { payload.report.complaint = `Reference: ${REFERENCE}\n${"x".repeat(2_000)}`; }],
			["evidence missing", (payload) => { delete payload.evidence; }],
			["evidence tampered", (payload) => { payload.evidence.filename = "other.png"; }],
			["evidence type", (payload) => { payload.evidence.mimeType = "application/pdf"; }],
		];
		for (const [name, mutate] of mutations) {
			const payload = stored();
			mutate(payload);
			expect(storedPublicDomainRegistrySubmissionPayload(payload), name).toBeUndefined();
		}
		expect(storedPublicDomainRegistrySubmissionPayload(null)).toBeUndefined();
		expect(storedPublicDomainRegistrySubmissionPayload("x")).toBeUndefined();
	});
});
