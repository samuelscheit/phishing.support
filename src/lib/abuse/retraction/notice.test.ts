import { describe, expect, test } from "bun:test";

import { useTemporaryDatabase } from "../../db/test_helpers";
import { createAbuseEmailDraft, routeGreeting } from "../mail/draft";
import { retractionNotice } from "./notice";

useTemporaryDatabase();

const report = {
	id: 381760952304931861n,
	allegationCategory: "phishing",
	submissionId: 381760952304931861n,
	reporterName: null,
	reporterContactEmail: null,
	description: "Credential phishing page.",
	legalBrandUrl: null,
};
const target = { normalizedTarget: "jhana-search.vercel.app", observedUrls: ["https://jhana-search.vercel.app/"] };
const facts = { url: "https://jhana-search.vercel.app/", target: "jhana-search.vercel.app", site: "jhana-search.vercel.app", reason: "jhana.ai links to it as its own search.", tag: "PS-aaaaaaaaaaaa", legitimate: true };

type Route = Parameters<typeof routeGreeting>[0];
const route = (overrides: Partial<Route>): Route & { createdAt: Date } => ({ routeType: "email", providerDisplayName: "Abuse", resolverProvenance: {}, resolutionSnapshot: {}, verifiedEmail: "abuse@vercel.com", createdAt: new Date("2026-11-30T00:00:00Z"), ...overrides });

/** The greeting line the route's original report opened with. */
async function reportGreeting(reported: ReturnType<typeof route>): Promise<string> {
	const draft = await createAbuseEmailDraft({ report, target, route: reported, recipient: reported.verifiedEmail! }, { generateSummary: async () => "The page imitates a sign-in." });
	return draft.body.split("\n")[0]!;
}
const retractionGreeting = (retracted: Route, addressee?: string) => retractionNotice({ greeting: routeGreeting(retracted, addressee), facts }).split("\n")[0]!;

describe("a retraction greets the provider as its report did", () => {
	test("an RDAP abuse entity named only \"Abuse\" is greeted by its organisation, never \"Abuse Abuse Team\" (Vercel, 2026-11-30)", async () => {
		const vercel = route({ resolverProvenance: { email: "abuse@vercel.com", entityName: "Abuse", organization: "Vercel-12" } });
		expect(await reportGreeting(vercel)).toBe("Hello Vercel-12 Abuse Team,");
		expect(retractionGreeting(vercel)).toBe("Hello Vercel-12 Abuse Team,");
	});

	test("every generic label falls through to the resolver's registrar or network owner, then the mailbox domain", async () => {
		const registrar = route({ providerDisplayName: "Abuse Contact", resolutionSnapshot: { registrar: { identity: { organization: "NAMECHEAP INC" } } }, verifiedEmail: "abuse@namecheap.com" });
		expect(await reportGreeting(registrar)).toBe("Hello Namecheap INC Abuse Team,");
		expect(retractionGreeting(registrar)).toBe("Hello Namecheap INC Abuse Team,");
		const bare = route({ providerDisplayName: "abuse team", verifiedEmail: "Abuse@Example-Host.net" });
		expect(retractionGreeting(bare)).toBe(await reportGreeting(bare));
		expect(retractionGreeting(bare)).toBe("Hello example-host.net Abuse Team,");
	});

	test("a provider named by its route keeps its name, and an operator-approved mail's label wins", async () => {
		const netcraft = route({ providerDisplayName: "Netcraft", verifiedEmail: "scam@netcraft.com" });
		expect(retractionGreeting(netcraft)).toBe(await reportGreeting(netcraft));
		expect(retractionGreeting(netcraft)).toBe("Hello Netcraft Abuse Team,");
		const approved = route({ resolutionSnapshot: { approvalDraft: { subject: "Report", body: "Hello Vercel Trust Team,\n\nA report.", recipientLabel: "Vercel Inc." } } });
		expect(retractionGreeting(approved)).toBe("Hello Vercel Inc. Abuse Team,");
	});

	test("a provider's own form is greeted by the provider, never by the registrar the target's snapshot names", () => {
		const snapshot = { registrar: { identity: { name: "URL Solutions, Inc.", organization: "URL Solutions, Inc." } } };
		expect(retractionGreeting(route({ routeType: "provider_submission", providerDisplayName: "Netcraft", resolutionSnapshot: snapshot, verifiedEmail: null }))).toBe("Hello Netcraft Abuse Team,");
		// The registrar's own mail route keeps the registrar's name.
		expect(retractionGreeting(route({ providerDisplayName: "Registrar Abuse Contact", resolutionSnapshot: snapshot, verifiedEmail: "abuse@pananames.com" }))).toBe("Hello Url Solutions, Inc. Abuse Team,");
	});

	test("a provider naming a trust and safety team for follow-ups is greeted by it", () => {
		expect(retractionGreeting(route({ providerDisplayName: "Cloudflare" }), "Cloudflare")).toBe("Hello Cloudflare Trust & Safety,");
	});
});
