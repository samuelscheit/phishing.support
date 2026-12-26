import { expect, test } from "bun:test";

import { authorityById } from "./authorities";
import type { DossierSite } from "./dossier";
import { preservationNoticeDraft } from "./drafts";

function siteWithReports(reports: DossierSite["reports"]): DossierSite {
	return {
		key: "11:101",
		memberKeys: ["11:101"],
		observations: [],
		submissionId: "11",
		reportId: "101",
		url: "https://lure.example.org/login",
		pages: [],
		host: "lure.example.org",
		firstSeenAt: "2026-11-10T08:00:00.000Z",
		dns: { a: [], aaaa: [], cname: [], ns: [] },
		dataDestinations: [],
		impersonates: [],
		reports,
		correspondence: [],
		evidence: [],
		indicators: [],
	};
}

const baseParams = {
	recipient: "Abuse@Host.Example",
	recipientLabel: "Example Host",
	authority: authorityById("by-zcb")!,
	caseReference: "401 UJs 1234/26",
	complainant: { name: "Test", addressLines: ["Musterstraße 1", "80331 München"] },
	caseTag: "PS-12345678",
};

test("preservationNoticeDraft skips an earlier bounced route and uses the later delivered email route with ticket", () => {
	const draft = preservationNoticeDraft({
		...baseParams,
		sites: [siteWithReports([
			{
				routeId: "1",
				provider: "Example Host",
				target: "lure.example.org",
				channel: "email",
				contact: "abuse@host.example",
				status: "delivery_failed",
			},
			{
				routeId: "2",
				provider: "Example Host",
				target: "lure.example.org",
				channel: "email",
				contact: "abuse@host.example",
				status: "acknowledged",
				reportedAt: "2026-11-10T09:15:00.000Z",
				confirmationId: "TKT-900",
			},
		])],
	});

	expect(draft.body).toContain("- https://lure.example.org/login (reported to you on 2026-11-10, ticket TKT-900)");
});

test("preservationNoticeDraft requires an email route and prefers a delivered email route with a confirmationId", () => {
	const draft = preservationNoticeDraft({
		...baseParams,
		sites: [siteWithReports([
			{
				routeId: "1",
				provider: "Example Host",
				target: "lure.example.org",
				channel: "form",
				contact: "abuse@host.example",
				status: "submitted",
				reportedAt: "2026-11-09T09:00:00.000Z",
				confirmationId: "FORM-1",
			},
			{
				routeId: "2",
				provider: "Example Host",
				target: "lure.example.org",
				channel: "email",
				contact: "abuse@host.example",
				status: "awaiting_provider_reply",
				reportedAt: "2026-11-10T09:00:00.000Z",
			},
			{
				routeId: "3",
				provider: "Example Host",
				target: "lure.example.org",
				channel: "email",
				contact: "abuse@host.example",
				status: "acknowledged",
				reportedAt: "2026-11-11T10:00:00.000Z",
				confirmationId: "MAIL-77",
			},
		])],
	});

	expect(draft.body).toContain("- https://lure.example.org/login (reported to you on 2026-11-11, ticket MAIL-77)");
	expect(draft.body).not.toContain("FORM-1");
});
