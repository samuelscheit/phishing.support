import { describe, expect, test } from "bun:test";

import { providerDefinitionHasValidHash } from "../kit/pin";
import { NETCRAFT_PROVIDER } from "./definition";
import {
	buildNetcraftReportUrlsBody,
	buildNetcraftSubmissionPayload,
	makeNetcraftReason,
	storedNetcraftSubmissionPayload,
} from "./payload";

describe("Netcraft submission payload", () => {
	test("pins the reviewed supplemental API definition", () => {
		expect(NETCRAFT_PROVIDER.supplemental).toBeTrue();
		expect(NETCRAFT_PROVIDER.exactMailboxes).toEqual([]);
		expect(NETCRAFT_PROVIDER.supplementalTargets).toEqual([
			{ targetType: "domain", requiresObservedUrl: true },
			{ targetType: "ip", requiresObservedUrl: true },
			{ targetType: "service_account", requiresObservedUrl: true, normalizedTargetPattern: "^short-link:" },
		]);
		expect(providerDefinitionHasValidHash(NETCRAFT_PROVIDER)).toBeTrue();
	});

	test("preserves every normalized observed URL in one documented v3 request", () => {
		const payload = buildNetcraftSubmissionPayload({
			target: "phishing.example.com",
			observedUrls: [
				"https://login.phishing.example.com/collect#discarded",
				"https://phishing.example.com/alternate",
			],
			description: "The target hosts a credential-harvesting page impersonating the protected brand.",
			legalBrandUrl: "https://brand.example.com/legitimate-service",
			reporterEmail: " Netcraft-Reports@Phishing.Support ",
		});

		expect(payload).toMatchObject({
			adapter: "netcraft_report_urls_v3",
			target: {
				normalizedTarget: "phishing.example.com",
				observedUrls: [
					"https://login.phishing.example.com/collect",
					"https://phishing.example.com/alternate",
				],
			},
			report: {
				reporterEmail: "netcraft-reports@phishing.support",
			},
		});
		if (!payload) throw new Error("Expected a Netcraft payload.");
		expect(payload.report.reason).toContain("Impersonated brand: https://brand.example.com/legitimate-service");
		expect(buildNetcraftReportUrlsBody(payload)).toEqual({
			email: "netcraft-reports@phishing.support",
			reason: payload.report.reason,
			urls: [
				{ url: "https://login.phishing.example.com/collect" },
				{ url: "https://phishing.example.com/alternate" },
			],
		});
		expect(storedNetcraftSubmissionPayload(payload)).toEqual(payload);
		// Quoted markup goes out spelled so that Netcraft's firewall lets it through; the stored draft keeps it as written.
		const quoting = { ...payload, report: { ...payload.report, reason: `${payload.report.reason}\nThe page loads <script src="kit.js"></script> and <meta http-equiv="refresh">.` } };
		expect(buildNetcraftReportUrlsBody(quoting).reason).toEndWith("The page loads ＜script src=\"kit.js\"＞＜/script＞ and ＜meta http-equiv=\"refresh\"＞.");
	});

	test("bounds the API reason and refuses URL or reporter identity drift", () => {
		const reason = makeNetcraftReason({
			description: ("credential theft on an impersonating page ").repeat(400),
			legalBrandUrl: "https://brand.example.com/",
		});
		expect(reason).toBeDefined();
		expect(reason!.length).toBeLessThanOrEqual(NETCRAFT_PROVIDER.maximumReasonLength);

		expect(buildNetcraftSubmissionPayload({
			target: "phishing.example.com",
			observedUrls: ["https://unrelated.example.com/collect"],
			description: "Credential theft.",
			reporterEmail: "reports@phishing.support",
		})).toBeUndefined();
		expect(buildNetcraftSubmissionPayload({
			target: "phishing.example.com",
			observedUrls: ["https://phishing.example.com/collect"],
			description: "Credential theft.",
			reporterEmail: "not a mailbox",
		})).toBeUndefined();
		expect(buildNetcraftSubmissionPayload({
			target: "kjdqwdigao4ftd6c27fyxfzylm6xabfdxmp7sjp55w5bhrrvxl3dhjad.onion",
			observedUrls: ["http://kjdqwdigao4ftd6c27fyxfzylm6xabfdxmp7sjp55w5bhrrvxl3dhjad.onion/login"],
			description: "Credential theft on a Tor hidden service.",
			reporterEmail: "reports@phishing.support",
		})).toBeUndefined();
	});
});
