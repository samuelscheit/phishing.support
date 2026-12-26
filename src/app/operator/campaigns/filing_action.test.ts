import { expect, test } from "bun:test";

import { filingAction } from "./filing_action";

test("the inbox and email control explain pending filings, conflicts and recipients without new sites", () => {
	const prior = { hasComplaint: true, draft: false, pending: false, ambiguous: false, newSites: 0 };
	expect(filingAction({ ...prior, ambiguous: true })).toEqual({ label: "Review prior filings" });
	expect(filingAction({ ...prior, pending: true })).toEqual({ label: "Filing pending" });
	expect(filingAction({ ...prior, pending: true, draft: true })).toEqual({ label: "Draft awaiting approval" });
	expect(filingAction(prior)).toEqual({ label: "All sites reported" });
	expect(filingAction({ ...prior, newSites: 1 })).toEqual({ label: "Draft supplement (1 new)", action: "supplement" });
	expect(filingAction({ ...prior, hasComplaint: false, newSites: 1 })).toEqual({ label: "Draft complaint", action: "complaint" });
});
