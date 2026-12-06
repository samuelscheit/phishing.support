import { describe, expect, test } from "bun:test";

import { selectProviderEvidenceImageArtifact } from "../kit/evidence";
import { DESCRIPTION as description, PNG, pngArtifact as artifact } from "../kit/testing";
import { reportReferencesIn } from "../kit/report_reference";
import { NAME_COM_PROVIDER as PROVIDER } from "./definition";
import {
	buildNameComSubmissionPayload,
	nameComBrand,
	nameComReportUrls,
	NAME_COM_EVIDENCE_CONTRACT,
	storedNameComSubmissionPayload,
	type NameComReportInput,
} from "./payload";

const REFERENCE = "PS-8fc84cc01019-R7";
const FOUND_AT = new Date("2026-12-05T14:01:02.345Z");
const select = (artifacts: Parameters<typeof selectProviderEvidenceImageArtifact>[0]) => selectProviderEvidenceImageArtifact(artifacts, NAME_COM_EVIDENCE_CONTRACT);
const evidence = select([artifact(9n)])!;

function input(overrides: Partial<NameComReportInput> = {}): NameComReportInput {
	return {
		target: "login-example-phish.com",
		observedUrls: ["https://login-example-phish.com/signin", "https://other.example/x"],
		description: `Impersonated brand: Example Bank. ${description}`,
		allegationCategory: "phishing",
		legalBrandUrl: "https://www.examplebank.com/",
		trackingId: REFERENCE,
		caseUrl: "https://phishing.support/submissions/377486973465530391",
		hostingLine: "Hosting IP address: 203.0.113.7 (login-example-phish.com resolved to 203.0.113.7).",
		evidence,
		foundAt: FOUND_AT,
		...overrides,
	};
}

describe("definition", () => {
	test("pins CleanDNS's form for the client namecom, and the reporter", () => {
		expect(PROVIDER.key).toBe("name_com");
		expect(PROVIDER.contentHash).toMatch(/^[a-f0-9]{64}$/);
		expect(PROVIDER.exactMailboxes).toEqual(["abuse@name.com"]);
		expect(PROVIDER.registrarIds).toEqual([625]);
		expect(PROVIDER.reporter).toEqual({ name: "Phishing Support", email: "support@phishing.support" });
		expect(PROVIDER.form).toMatchObject({ client: "namecom", name: "Name.com", origin: "https://abuse.cleandns.space", api: "https://dal-api.cleandns.space", formSelector: "input[name=email]" });
	});
});

describe("draft", () => {
	test("a phishing report: the first URL of the target, the analysis' brand, the found date and the reference-led description", () => {
		const payload = buildNameComSubmissionPayload(input())!;
		expect(payload).toMatchObject({
			adapter: "name_com_cleandns_v1",
			target: { host: "login-example-phish.com", domain: "login-example-phish.com", observedUrl: "https://login-example-phish.com/signin" },
			report: { trackingId: REFERENCE, type: "phishing", brand: "Example Bank", foundAt: "2026-12-05T14:01:02.345Z" },
			evidence,
		});
		const text = payload.report.description;
		expect(text.startsWith(`Reference: ${REFERENCE}\n\nReported URLs:\n- https://login-example-phish.com/signin\n\n`)).toBeTrue();
		expect(text).not.toContain("other.example");
		expect(text).toContain("Hosting IP address: 203.0.113.7");
		expect(text.endsWith("Case details and screenshots: https://phishing.support/submissions/377486973465530391")).toBeTrue();
		expect(reportReferencesIn(text)).toEqual([REFERENCE]);
	});

	test("a subdomain target keeps its host and names the registrable domain", () => {
		const payload = buildNameComSubmissionPayload(input({ target: "pep.snacks1.com", observedUrls: ["https://pep.snacks1.com/login"] }))!;
		expect(payload.target).toEqual({ host: "pep.snacks1.com", domain: "snacks1.com", observedUrl: "https://pep.snacks1.com/login" });
	});

	test("without a label the brand is the brand site's own name; with neither, a phishing report is not drafted", () => {
		expect(buildNameComSubmissionPayload(input({ description }))!.report.brand).toBe("Examplebank");
		expect(buildNameComSubmissionPayload(input({ description, legalBrandUrl: null }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ legalBrandUrl: "not a url" }))).toBeUndefined();
		// Fraud and other allegations file as phishing, so they need a brand too.
		expect(buildNameComSubmissionPayload(input({ allegationCategory: "fraud" }))!.report.type).toBe("phishing");
		expect(buildNameComSubmissionPayload(input({ allegationCategory: "fraud", legalBrandUrl: null }))).toBeUndefined();
	});

	test("a malware report files as malware without a brand, with its own wording", () => {
		const payload = buildNameComSubmissionPayload(input({ allegationCategory: "malware", legalBrandUrl: null, description: "The page serves a payload: sha256 abc, detected as a stealer." }))!;
		expect(payload.report).toMatchObject({ type: "malware", brand: null });
		expect(payload.report.description).toContain("A suspected malware distribution domain report");
		expect(nameComBrand({ allegationCategory: "malware", description, legalBrandUrl: "https://www.examplebank.com/" })).toBeNull();
	});

	test("a brand label longer than the field is cut to it", () => {
		const long = `Impersonated brand: ${"Example Bank Holdings ".repeat(3)}International`;
		expect(nameComBrand({ allegationCategory: "phishing", description: long, legalBrandUrl: "https://www.examplebank.com/" })!.length).toBeLessThanOrEqual(PROVIDER.brandMaximumLength);
	});

	test("never exceeds 2000 characters, whatever the parts are", () => {
		const longPath = "a".repeat(450);
		const urls = Array.from({ length: 12 }, (_, index) => `https://login-example-phish.com/${longPath}${index}`);
		const payload = buildNameComSubmissionPayload(input({ observedUrls: urls, hostingLine: "H".repeat(3_000), description: `${description} ${"More evidence. ".repeat(400)}` }))!;
		expect(payload.report.description.length).toBeLessThanOrEqual(2_000);
		expect(payload.target.observedUrl).toBe(urls[0]!);
	});

	test("URLs: the first that fit, deduplicated; the domain's root when none is observed", () => {
		expect(nameComReportUrls("a.com", ["https://a.com/x", "https://a.com/x", "https://b.com/", "not a url"])).toEqual(["https://a.com/x"]);
		expect(nameComReportUrls("a.com", [])).toEqual(["https://a.com/"]);
		expect(buildNameComSubmissionPayload(input({ observedUrls: [] }))!.target.observedUrl).toBe("https://login-example-phish.com/");
	});

	test("nothing is drafted without a screenshot, a domain target, a good reference, a description or a valid date", () => {
		expect(buildNameComSubmissionPayload(input({ evidence: null }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ target: "203.0.113.7" }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ target: "not a host" }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ trackingId: "PS-1" }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ description: "" }))).toBeUndefined();
		expect(buildNameComSubmissionPayload(input({ foundAt: new Date(Number.NaN) }))).toBeUndefined();
	});
});

describe("screenshot", () => {
	test("the first intact png/jpeg within 32 MiB is selected; others are skipped", () => {
		const oversized = Buffer.concat([PNG, Buffer.alloc(32 * 1024 * 1024)]);
		expect(select([artifact(1n, oversized), artifact(2n, Buffer.from("nope")), artifact(3n, PNG, "application/pdf"), artifact(4n)])?.artifactId).toBe("4");
		expect(select([])).toBeUndefined();
	});
});

describe("stored payload", () => {
	const stored = (overrides: Partial<NameComReportInput> = {}) => JSON.parse(JSON.stringify(buildNameComSubmissionPayload(input(overrides))!)) as Record<string, any>;

	test("round-trips exactly, for phishing and malware", () => {
		const phishing = stored();
		expect(storedNameComSubmissionPayload(phishing)).toEqual(phishing as never);
		expect(phishing.evidence.filename).toMatch(/^name_com_report_9_[a-f0-9]{12}\.png$/);
		const malware = stored({ allegationCategory: "malware" });
		expect(storedNameComSubmissionPayload(malware)).toEqual(malware as never);
	});

	test("anything else is refused", () => {
		const mutations: Array<[string, (payload: Record<string, any>) => void]> = [
			["old adapter", (payload) => { payload.adapter = "name_com_report_v1"; }],
			["old definition", (payload) => { payload.definition.version = "2026-11-21.1"; }],
			["domain not normalized", (payload) => { payload.target.domain = "Login-Example-Phish.com"; }],
			["url of another host", (payload) => { payload.target.observedUrl = "https://other.example/x"; }],
			["url not normalized", (payload) => { payload.target.observedUrl = "HTTPS://login-example-phish.com/signin"; }],
			["tracking id", (payload) => { payload.report.trackingId = "PS-xyz-R1"; }],
			["description not led by the reference", (payload) => { payload.report.description = `Reference: PS-8fc84cc01019-R8\n\n${payload.report.description}`; }],
			["description too long", (payload) => { payload.report.description = `Reference: ${REFERENCE}\n${"x".repeat(2_000)}`; }],
			["unknown type", (payload) => { payload.report.type = "spam"; }],
			["phishing without brand", (payload) => { payload.report.brand = null; }],
			["malware with brand", (payload) => { payload.report.type = "malware"; }],
			["one-letter brand", (payload) => { payload.report.brand = "X"; }],
			["date not ISO", (payload) => { payload.report.foundAt = "2026-12-05"; }],
			["date nonsense", (payload) => { payload.report.foundAt = "yesterday"; }],
			["evidence missing", (payload) => { delete payload.evidence; }],
			["evidence null", (payload) => { payload.evidence = null; }],
			["evidence tampered", (payload) => { payload.evidence.filename = "other.png"; }],
		];
		for (const [name, mutate] of mutations) {
			const payload = stored();
			mutate(payload);
			expect(storedNameComSubmissionPayload(payload), name).toBeUndefined();
		}
		expect(storedNameComSubmissionPayload(null)).toBeUndefined();
	});
});
