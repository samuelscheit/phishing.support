import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "@/lib/db/test_helpers";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";

useTemporaryDatabase();

describe("AbuseRepository.findVerifiedRegistrarMailboxes", () => {
	test("returns the most recent RDAP-verified mailbox and fallbacks for an IANA registrar ID", async () => {
		const request = await validateAbuseReportRequest({
			targets: ["example-gransy.com"],
			allegationCategory: "malware",
			description: "Malware distribution site.",
			observedUrls: [{ target: "example-gransy.com", urls: ["https://example-gransy.com/"] }],
		});
		const created = await AbuseRepository.createReport({ request, reporter: {} });
		const [target] = await AbuseRepository.listTargets(created.reportId);

		// A non-RDAP WHOIS route must not be treated as RDAP-verified source data.
		await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:whois-only@regtons.com",
			providerRegistryKey: "email:regtons.com",
			providerDisplayName: "Gransy WHOIS",
			routeType: "email",
			verifiedEmail: "whois-only@regtons.com",
			resolverProvenance: { source: "domain_whois", email: "whois-only@regtons.com" },
			resolutionSnapshot: { registrar: { id: 1505 } },
			status: "verified",
		});
		expect(await AbuseRepository.findVerifiedRegistrarMailboxes(1505)).toEqual([]);

		// An RDAP-verified route for registrar #1505 is returned with its fallbacks.
		await AbuseRepository.upsertResolvedRoute(target!.id, {
			routeKey: "email:abuse@regtons.com",
			providerRegistryKey: "email:regtons.com",
			providerDisplayName: "Gransy, s.r.o.",
			routeType: "email",
			verifiedEmail: "abuse@regtons.com",
			resolverProvenance: {
				source: "registrar_rdap",
				email: "abuse@regtons.com",
				fallbackContacts: [{ email: "support@regtons.com", source: "domain_rdap" }],
			},
			resolutionSnapshot: { registrar: { id: 1505 } },
			status: "verified",
		});

		expect(await AbuseRepository.findVerifiedRegistrarMailboxes(1505)).toEqual([
			"abuse@regtons.com",
			"support@regtons.com",
		]);
		expect(await AbuseRepository.findVerifiedRegistrarMailboxes(999999)).toEqual([]);
		expect(await AbuseRepository.findVerifiedRegistrarMailboxes(0)).toEqual([]);
	});
});
