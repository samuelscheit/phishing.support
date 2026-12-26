import { describe, expect, test } from "bun:test";

import type { Dossier, DossierIndicator, DossierSite } from "../referral/dossier";
import { brandAttachments, brandReportDraft, brandSupplementDraft } from "./drafts";

const TOKEN = "7001:AAEsecretSecretSecretSecretSecret0123";
const CANARY_PASSWORD = "Xq7!canary-Password-91";

function site(index: number, overrides: Partial<DossierSite> = {}): DossierSite {
	const host = `dhl-paket-${index}.top`;
	const key = overrides.key ?? `${index}:${index}`;
	return {
		key,
		memberKeys: [key],
		observations: [],
		submissionId: String(index),
		reportId: String(index),
		url: `https://${host}/login`,
		pages: [],
		host,
		firstSeenAt: `2026-12-0${1 + (index % 5)}T08:00:00.000Z`,
		registrar: "Example Registrar Ltd",
		dns: { a: [], aaaa: [], cname: [], ns: [] },
		dataDestinations: [{ url: `https://${host}/post.php`, method: "POST", fields: ["email", "password"], sameSite: true }],
		verdict: { finding: "phishing", basis: "credential_theft", quote: "Ihre Sendung wartet. Bitte bestätigen Sie Ihre Daten.", impersonates: { name: "DHL", officialUrl: "https://www.dhl.de/" }, fields: ["E-Mail", "Passwort"] },
		visit: { outcome: "completed", actions: [{ kind: "type", text: `password: ${CANARY_PASSWORD}` }], accessSteps: [] },
		impersonates: ["DHL"],
		reports: [{ provider: "Hostinger", target: host, channel: "email", contact: "abuse@hostinger.com", status: "acknowledged", reportedAt: "2026-12-02T09:00:00.000Z", confirmationId: "T-1" }],
		correspondence: [],
		evidence: [{ artifactId: String(index), name: "capture.mhtml", kind: "website_mhtml", sha256: "c".repeat(64), size: 10 }],
		indicators: [],
		...overrides,
	};
}

const telegram: DossierIndicator = {
	kind: "operator_server",
	value: "telegram-bot:7001",
	links: true,
	evidence: { roles: ["receives_data"], backendKind: "telegram_bot", endpointUrl: `https://api.telegram.org/bot${TOKEN}/sendMessage`, method: "POST", telegram: { token: TOKEN, botId: "7001", username: "dhl_paket_bot", chatId: "-100200300" } },
	sites: [],
};
const kit: DossierIndicator = { kind: "kit_fingerprint", value: "a".repeat(64), links: true, evidence: { fileKind: "script", size: 18_000 }, sites: [] };

function dossier(sites: DossierSite[], indicators: DossierIndicator[] = []): Dossier {
	return {
		campaignId: "4242",
		generatedAt: "2026-12-06T00:00:00.000Z",
		firstSeenAt: sites[0]!.firstSeenAt,
		lastSeenAt: sites.at(-1)!.firstSeenAt,
		sites,
		indicators,
		infrastructure: [],
		impersonates: ["DHL"],
		dataRequested: [],
		requestedFields: ["email", "password"],
	};
}

const urlsIn = (body: string) => [...new Set((body.match(/https?:\/\/[^\s<>'"`)]+/g) ?? []).map((url) => url.replace(/[),.;!?]+$/, "")))];

describe("brand report", () => {
	const dhlSites = [site(1), site(2), site(3)];
	const other = site(9, { url: "https://paypal-konto.top/signin", host: "paypal-konto.top", verdict: { finding: "phishing", impersonates: { name: "PayPal", officialUrl: "https://www.paypal.com/" }, fields: [] }, impersonates: ["PayPal"] });
	const full = dossier([...dhlSites, other], [
		{ ...telegram, sites: dhlSites.map((one) => one.url) },
		{ ...kit, sites: [dhlSites[0]!.url, other.url] },
		{ kind: "kit_fingerprint", value: "b".repeat(64), links: true, evidence: { fileKind: "script", size: 1 }, sites: [other.url] },
	]);
	const draft = brandReportDraft({ dossier: full, owner: { name: "DHL Group" }, brandSites: dhlSites, summary: "Fake DHL parcel pages ask for a customs fee.", caseTag: "PS-0a1b2c3d" });

	test("names the brand, the count, the period and the case tag in the subject", () => {
		expect(draft.subject).toBe("Phishing campaign impersonating DHL Group: 3 sites, 2026-12-02 to 2026-12-04 [PS-0a1b2c3d]");
		expect(draft.body.startsWith("Hello DHL Group anti-phishing team,\n")).toBe(true);
	});

	test("lists only the brand's own sites, counts the others, and keeps the linking indicators that touch the brand's sites", () => {
		for (const one of dhlSites) expect(draft.body).toContain(one.url);
		expect(draft.body).not.toContain("paypal-konto.top");
		expect(draft.body).toContain("The campaign page lists 1 more site imitating other brands.");
		expect(draft.body).toContain("Technical matches are leads and do not establish common control.");
		expect(draft.body).not.toContain("same operator");
		expect(draft.body).toContain("Telegram bot 7001 (@dhl_paket_bot)");
		expect(draft.body).toContain(`Identical kit file (script, 18000 bytes, SHA-256 ${"a".repeat(64)})`);
		expect(draft.body).not.toContain("b".repeat(64));
		expect(draft.body).toContain('page says: "Ihre Sendung wartet. Bitte bestätigen Sie Ihre Daten."');
		expect(draft.body).toContain("takedown reports: Hostinger <abuse@hostinger.com>: reported 2026-12-02 09:00 UTC, confirmed by the provider, ticket T-1");
		expect(draft.body).toContain("Fake DHL parcel pages ask for a customs fee. We confirmed the 3 sites between");
		expect(draft.body).toContain("They ask visitors for: email address, password.");
	});

	test("links the campaign page and the evidence archive, and warns against using the published tokens", () => {
		expect(draft.body).toContain("https://phishing.support/campaigns/4242\n");
		expect(draft.body).toContain("https://phishing.support/campaigns/4242/evidence.zip\n");
		expect(draft.body).toContain("We have not used the bot and webhook tokens the pages published");
		const withoutTokens = brandReportDraft({ dossier: dossier(dhlSites, [{ ...kit, sites: [dhlSites[0]!.url] }]), owner: { name: "DHL Group" }, brandSites: dhlSites, caseTag: "PS-1" });
		expect(withoutTokens.body).not.toContain("tokens");
	});

	test("never carries a synthetic value our browser typed, and every link is a site, an indicator, or ours", () => {
		expect(draft.body).not.toContain(CANARY_PASSWORD);
		const allowed = new Set([
			...full.sites.flatMap((one) => [one.url, ...one.dataDestinations.map((destination) => destination.url)]),
			`https://api.telegram.org/bot${TOKEN}/sendMessage`,
			"https://phishing.support/campaigns/4242",
			"https://phishing.support/campaigns/4242/evidence.zip",
			"https://phishing.support",
		]);
		expect(urlsIn(draft.body).filter((url) => !allowed.has(url))).toEqual([]);
	});

	test("shows the brand's own servers the kit relays to only when there are some", () => {
		expect(draft.body).not.toContain("straight to your own servers");
		const relay = site(5, { dataDestinations: [{ url: "https://api.dhl.de/v1/login", method: "POST", fields: ["password"], sameSite: false, brandOwned: "DHL's own server: shared certificate" }] });
		const relayed = brandReportDraft({ dossier: dossier([relay]), owner: { name: "DHL Group" }, brandSites: [relay], caseTag: "PS-2" });
		expect(relayed.body).toContain("The pages send what visitors type straight to your own servers");
		expect(relayed.body).toContain("- POST https://api.dhl.de/v1/login from https://dhl-paket-5.top (password)");
		expect(relayed.subject).toBe("Phishing campaign impersonating DHL Group: 1 site, 2026-12-01 [PS-2]");
		expect(relayed.body).toContain("The site below imitates DHL Group.");
	});

	test("lists at most 25 sites in the body and points to the CSV for the rest", () => {
		const many = Array.from({ length: 30 }, (_, index) => site(100 + index));
		const big = brandReportDraft({ dossier: dossier(many), owner: { name: "DHL Group" }, brandSites: many, caseTag: "PS-3" });
		expect(big.body).toContain("25. https://dhl-paket-124.top/login");
		expect(big.body).not.toContain("26. https://");
		expect(big.body).toContain("… and 5 more in the attached sites.csv.");
		const [sitesCsv] = brandAttachments(dossier(many), many);
		expect(sitesCsv!.content.toString("utf8").trim().split("\r\n")).toHaveLength(31);
	});

	test("attachments carry only the brand's sites and the indicators that touch them, naming only the brand's sites", () => {
		const [sitesCsv, indicatorsCsv] = brandAttachments(full, dhlSites);
		expect(sitesCsv!.content.toString("utf8")).not.toContain("paypal-konto.top");
		expect(indicatorsCsv!.content.toString("utf8")).toContain("telegram-bot:7001");
		expect(indicatorsCsv!.content.toString("utf8")).not.toContain("b".repeat(64));
		// The kit file is shared with the PayPal site, which the DHL table never names.
		expect(indicatorsCsv!.content.toString("utf8")).toContain("a".repeat(64));
		expect(indicatorsCsv!.content.toString("utf8")).not.toContain("paypal-konto.top");
	});

	test("a page's quote is repeated without the links, control characters or length an attacker put in it", () => {
		const hostile = site(7, { verdict: { finding: "phishing", quote: `Click https://evil.example/x?a=1 or javascript:alert(1)\u0000 now ${"x".repeat(500)}`, impersonates: { name: "DHL", officialUrl: "https://www.dhl.de/" }, fields: [] } });
		const draft = brandReportDraft({ dossier: dossier([hostile]), owner: { name: "DHL Group" }, brandSites: [hostile], caseTag: "PS-4" });
		expect(draft.body).not.toContain("evil.example");
		expect(draft.body).not.toContain("javascript:");
		expect(draft.body).not.toContain("\u0000");
		expect(draft.body).toContain('page says: "Click [link removed] or [link removed] now xxx');
		expect(draft.body).not.toContain("x".repeat(300));
	});

	test("lists at most 15 indicators in the body and points to the CSV for the rest", () => {
		const one = site(8);
		const many = Array.from({ length: 18 }, (_, index) => ({ ...kit, value: index.toString(16).padStart(64, "0"), sites: [one.url] }));
		const draft = brandReportDraft({ dossier: dossier([one], many), owner: { name: "DHL Group" }, brandSites: [one], caseTag: "PS-5" });
		expect(draft.body.match(/Kit file/g)).toHaveLength(15);
		expect(draft.body).not.toContain("Identical kit file");
		expect(draft.body).toContain("- … and 3 more in the attached indicators.csv.");
	});
});

describe("brand supplement", () => {
	test("carries only the new sites, refers to the first report by date and keeps the case tag", () => {
		const old = [site(1), site(2)];
		const fresh = site(3);
		const draft = brandSupplementDraft({ dossier: dossier([...old, fresh], [{ ...telegram, sites: [fresh.url, old[0]!.url] }]), owner: { name: "DHL Group" }, brandSites: [...old, fresh], newSites: [fresh], firstReportedAt: "2026-11-28T10:00:00.000Z", caseTag: "PS-0a1b2c3d" });
		expect(draft.subject).toBe("Update to our report of 2026-11-28: 1 more site of the phishing campaign impersonating DHL Group [PS-0a1b2c3d]");
		expect(draft.body).toContain("Since then we confirmed one more site in this campaign. It now includes 3 sites imitating DHL Group.");
		expect(draft.body).toContain(fresh.url);
		expect(draft.body).not.toContain(old[1]!.url);
		expect(draft.body).toContain("What ties the new sites to the campaign");
	});
});
