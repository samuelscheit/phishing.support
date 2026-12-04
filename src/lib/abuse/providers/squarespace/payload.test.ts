import { describe, expect, test } from "bun:test";

import { evidenceReferenceOf } from "../kit/evidence";
import { DESCRIPTION, PNG, TARGET, pngArtifact } from "../kit/testing";
import { SQUARESPACE_PROVIDER } from "./definition";
import {
	buildSquarespaceSubmissionPayload,
	SQUARESPACE_EVIDENCE_CONTRACT,
	squarespaceBrandName,
	squarespaceFormKind,
	squarespaceSubject,
	storedSquarespaceSubmissionPayload,
} from "./payload";
import { squarespaceProvider } from "./index";

const TRACKING_ID = "PS-0123456789ab-R202";
const EVIDENCE = evidenceReferenceOf(SQUARESPACE_EVIDENCE_CONTRACT, [pngArtifact(1n, PNG)])!;

describe("squarespace payload", () => {
	test("builds a verified phishing draft with offending URL, brand, subject, and required screenshot", () => {
		const payload = buildSquarespaceSubmissionPayload({
			target: `login.${TARGET}`,
			observedUrls: [`https://login.${TARGET}/signin`, `https://login.${TARGET}/verify`, "https://unrelated.example/x"],
			description: `Impersonated brand: Example Bank\n${DESCRIPTION}`,
			legalBrandUrl: "https://examplebank.com/login",
			allegationCategory: "phishing",
			trackingId: TRACKING_ID,
			hostingLine: "Hosted on Squarespace (AS53831).",
			caseUrl: "https://phishing.support/cases/101",
			evidence: EVIDENCE,
		});

		expect(payload).toBeDefined();
		expect(payload!.target).toEqual({ host: `login.${TARGET}`, domain: TARGET });
		expect(payload!.report.form).toBe("phishing");
		expect(payload!.report.ticketFormId).toBe("23532118441357");
		expect(payload!.report.offendingUrl).toBe(`https://login.${TARGET}/signin`);
		expect(payload!.report.impersonatedBrand).toBe("Example Bank");
		expect(payload!.report.subject).toBe(`Phishing report: login.${TARGET} [${TRACKING_ID}]`);
		expect(payload!.report.description).toStartWith(`Reference: ${TRACKING_ID}\n\nReported URLs:\n- https://login.${TARGET}/signin\n- https://login.${TARGET}/verify`);
		expect(payload!.report.description).not.toContain("unrelated.example");
		expect(payload!.report.description).toContain("Hosted on Squarespace (AS53831).");
		expect(payload!.report.description).toContain("https://phishing.support/cases/101");
		expect(payload!.evidence).toEqual(EVIDENCE);
		expect(storedSquarespaceSubmissionPayload(payload)).toEqual(payload);
	});

	test("routes malware allegations to the malware form and omits impersonated brand", () => {
		const payload = buildSquarespaceSubmissionPayload({
			target: TARGET,
			observedUrls: [`https://${TARGET}/dropper.exe`],
			description: "Serves Windows trojan dropper.exe after redirecting from a fake invoice.",
			legalBrandUrl: "https://examplebank.com",
			allegationCategory: "malware",
			trackingId: TRACKING_ID,
			evidence: EVIDENCE,
		});

		expect(payload).toBeDefined();
		expect(payload!.report.form).toBe("malware");
		expect(payload!.report.ticketFormId).toBe("23533543321357");
		expect(payload!.report.impersonatedBrand).toBeNull();
		expect(payload!.report.subject).toBe(`Malware report: ${TARGET} [${TRACKING_ID}]`);
		expect(payload!.report.description).toContain("malware distribution");
		expect(storedSquarespaceSubmissionPayload(payload)).toEqual(payload);
	});

	test("falls back to host root URL when no observed URL belongs to the target", () => {
		const payload = buildSquarespaceSubmissionPayload({
			target: TARGET,
			observedUrls: ["https://other.example/login"],
			description: DESCRIPTION,
			trackingId: TRACKING_ID,
			evidence: EVIDENCE,
		});

		expect(payload?.report.offendingUrl).toBe(`https://${TARGET}/`);
	});

	test("derives impersonated brand from legalBrandUrl when analysis omits brand, and returns null when neither exists", () => {
		expect(squarespaceBrandName("phishing", "Generic credential harvesting page.", "https://www.paypal.com/signin")).toBe("Paypal");
		expect(squarespaceBrandName("phishing", "Generic credential harvesting page.", null)).toBeNull();
		expect(squarespaceBrandName("malware", "Impersonated brand: PayPal", "https://paypal.com")).toBeNull();
		expect(squarespaceFormKind("fraud")).toBe("phishing");
		expect(squarespaceFormKind("impersonation")).toBe("phishing");
		expect(squarespaceFormKind("malware")).toBe("malware");
	});

	test("truncates overlong hostnames in the subject while preserving the tracking reference", () => {
		const longHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
		const subject = squarespaceSubject("phishing", longHost, TRACKING_ID);
		expect(subject.length).toBeLessThanOrEqual(SQUARESPACE_PROVIDER.subjectMaximumLength);
		expect(subject).toEndWith(`[${TRACKING_ID}]`);
	});

	test("refuses to build without a screenshot or with a non-public target", () => {
		expect(buildSquarespaceSubmissionPayload({
			target: TARGET,
			observedUrls: [`https://${TARGET}/`],
			description: DESCRIPTION,
			trackingId: TRACKING_ID,
			evidence: null,
		})).toBeUndefined();

		expect(buildSquarespaceSubmissionPayload({
			target: "localhost",
			observedUrls: ["http://localhost/"],
			description: DESCRIPTION,
			trackingId: TRACKING_ID,
			evidence: EVIDENCE,
		})).toBeUndefined();
	});

	test("stored reader rejects mismatched ticketFormId, malware with brand, or missing leading reference", () => {
		const valid = buildSquarespaceSubmissionPayload({
			target: TARGET,
			observedUrls: [`https://${TARGET}/login`],
			description: DESCRIPTION,
			trackingId: TRACKING_ID,
			evidence: EVIDENCE,
		})!;

		expect(storedSquarespaceSubmissionPayload({
			...valid,
			report: { ...valid.report, ticketFormId: SQUARESPACE_PROVIDER.forms.malware.ticketFormId },
		})).toBeUndefined();

		expect(storedSquarespaceSubmissionPayload({
			...valid,
			report: {
				...valid.report,
				form: "malware",
				ticketFormId: SQUARESPACE_PROVIDER.forms.malware.ticketFormId,
				impersonatedBrand: "Example Bank",
			},
		})).toBeUndefined();

		expect(storedSquarespaceSubmissionPayload({
			...valid,
			report: { ...valid.report, description: "Missing reference header" },
		})).toBeUndefined();
	});

	test("builds a report preview for a domain target", () => {
		const preview = squarespaceProvider.buildReportPreview?.({
			target: TARGET,
			observedUrls: [`https://${TARGET}/signin`],
			description: DESCRIPTION,
			allegationCategory: "phishing",
		});
		expect(preview).toContain(`https://${TARGET}/signin`);
		expect(preview).toContain("Squarespace");
	});
});
