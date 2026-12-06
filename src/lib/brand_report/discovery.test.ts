import { describe, expect, test } from "bun:test";

import { getDb } from "../db";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { validateAbuseReportRequest } from "../abuse/contracts";
import { AbuseRepository } from "../abuse/repository";
import { jobs } from "../abuse/schema";
import { CampaignRepository } from "../campaign/repository";
import { DAY_MS } from "../util/date_time";
import { listBrandOwnerChanges, loadDirectory, saveBrandOwner, setBrandOwnerEnabled } from "./directory";
import { discoverBrandChannel, discoveryJobKey, getDiscovery, pageText, RETRY_AFTER_FAILURE_MS, RETRY_AFTER_NONE_MS, type DiscoveryCandidate, type DiscoveryDependencies, type FetchedPage } from "./discovery";
import { runBrandDiscoveryJob, runBrandReportsJob } from "./job";
import { sendBrandReports } from "./service";

useTemporaryDatabase();

const BRAND = { domain: "kleine-bank.de", name: "Kleine Bank", officialUrl: "https://www.kleine-bank.de/" };
const SECURITY_PAGE = "https://www.kleine-bank.de/sicherheit/phishing";
const QUOTE = "Leiten Sie verdächtige E-Mails und gefälschte Webseiten an phishing@kleine-bank.de weiter.";
const NOW = new Date("2026-12-06T12:00:00Z");

/** A fake web: each URL answers with its page (as HTML), or redirects to another URL first. */
function web(pages: Record<string, string | { redirect: string }>): (url: string) => Promise<FetchedPage | undefined> {
	return async (url) => {
		let current = url;
		for (let hops = 0; hops < 5; hops++) {
			const page = pages[current];
			if (page === undefined) return undefined;
			if (typeof page === "object") {
				current = page.redirect;
				continue;
			}
			return { url: current, text: pageText(page) };
		}
		return undefined;
	};
}

const bankWeb = (extra: Record<string, string | { redirect: string }> = {}) => web({
	[BRAND.officialUrl]: "<html><body><h1>Kleine Bank</h1></body></html>",
	[SECURITY_PAGE]: `<html><body><script>var x = 1;</script><h2>Phishing</h2><p>Leiten Sie verdächtige E-Mails und gefälschte Webseiten an <a href="mailto:phishing@kleine-bank.de">phishing@kleine-bank.de</a> weiter.</p></body></html>`,
	...extra,
});

const proposes = (...candidates: DiscoveryCandidate[]) => async () => candidates;
const good: DiscoveryCandidate = { channel: "email", value: "phishing@kleine-bank.de", sourceUrl: SECURITY_PAGE, quote: QUOTE };
const deps = (overrides: Partial<DiscoveryDependencies> = {}): DiscoveryDependencies => ({ findCandidates: proposes(good), fetchPage: bankWeb(), now: () => NOW, ...overrides });

describe("brand channel discovery", () => {
	test("a channel proven on the brand's own page is written to the directory as verified, with its source and quote, and logged", async () => {
		const discovery = await discoverBrandChannel(BRAND, deps());
		expect(discovery).toMatchObject({ domain: "kleine-bank.de", status: "found", ownerId: "kleine-bank-de", nextAttemptAt: null });
		const owner = (await loadDirectory()).byId("kleine-bank-de")!;
		expect(owner).toMatchObject({ name: "Kleine Bank", domains: ["kleine-bank.de"], channel: { kind: "email", address: "phishing@kleine-bank.de" }, confidence: "verified", source: SECURITY_PAGE, quote: QUOTE, addedBy: "discovery", enabled: true });
		expect(await listBrandOwnerChanges("kleine-bank-de")).toMatchObject([{ actor: "discovery", reason: "discovered on the brand's own page" }]);
		// The directory knows the brand now: nothing is searched again.
		expect(await discoverBrandChannel(BRAND, deps({ findCandidates: async () => { throw new Error("must not be asked"); } }))).toBeUndefined();
	});

	test("rejects, writes nothing for, and searches again in 30 days: a quote not on the page, an address not on it, a foreign mailbox, a page off the brand's site, a page redirecting off it, and a quote about something else", async () => {
		const cases: Array<[DiscoveryCandidate, string, Record<string, string | { redirect: string }>?]> = [
			[{ ...good, quote: "Bitte schreiben Sie an phishing@kleine-bank.de, wir antworten sofort." }, "the quote is not on"],
			[{ ...good, value: "phish@kleine-bank.de" }, "the quote does not name phish@kleine-bank.de"],
			[{ ...good, value: "phishing@verbraucherzentrale.nrw" }, "is not on the brand's own domain"],
			[{ ...good, sourceUrl: "https://ratgeber-blog.de/kleine-bank" }, "is not on the brand's own site"],
			[{ ...good, sourceUrl: "https://www.kleine-bank.de/weiter" }, "redirects off the brand's https site", { "https://www.kleine-bank.de/weiter": { redirect: "https://ratgeber-blog.de/x" }, "https://ratgeber-blog.de/x": `<p>${QUOTE}</p>` }],
			[{ ...good, sourceUrl: "http://www.kleine-bank.de/sicherheit/phishing" }, "is not an https page"],
			// The page warns of phishing in one place and names another mailbox elsewhere: the quote must name the address.
			[{ ...good, value: "presse@kleine-bank.de" }, "the quote does not name presse@kleine-bank.de", { [SECURITY_PAGE]: `<p>${QUOTE}</p><footer>Presse: presse@kleine-bank.de</footer>` }],
			// A longer address containing the proposed one is not it.
			[{ ...good, quote: "Melden Sie Phishing an anti-phishing@kleine-bank.de.", value: "phishing@kleine-bank.de" }, "the quote does not name phishing@kleine-bank.de", { [SECURITY_PAGE]: "<p>Melden Sie Phishing an anti-phishing@kleine-bank.de.</p>" }],
			[{ ...good, quote: "Kontakt: phishing@kleine-bank.de" }, "does not speak of phishing", { [SECURITY_PAGE]: "<p>Kontakt: phishing@kleine-bank.de</p>" }],
		];
		for (const [candidate, reason, pages] of cases) {
			const db = await getDb();
			db.delete((await import("./schema")).brandChannelDiscoveries).run();
			const discovery = await discoverBrandChannel(BRAND, deps({ findCandidates: proposes(candidate), ...(pages ? { fetchPage: bankWeb(pages) } : {}) }));
			expect(discovery?.status).toBe("rejected");
			expect(discovery?.rejection).toContain(reason);
			expect(discovery?.nextAttemptAt).toEqual(new Date(NOW.getTime() + RETRY_AFTER_NONE_MS));
			expect((await loadDirectory()).byId("kleine-bank-de")).toBeUndefined();
		}
		// Within the 30 days nothing is searched; after them it is.
		expect(await discoverBrandChannel(BRAND, deps({ now: () => new Date(NOW.getTime() + 29 * DAY_MS) }))).toBeUndefined();
		expect((await discoverBrandChannel(BRAND, deps({ now: () => new Date(NOW.getTime() + 31 * DAY_MS) })))?.status).toBe("found");
	});

	test("a brand that names nothing is 'none'; a failing search is retried after a day", async () => {
		expect(await discoverBrandChannel(BRAND, deps({ findCandidates: proposes() }))).toMatchObject({ status: "none", rejection: null });
		const other = { ...BRAND, domain: "andere-bank.de", officialUrl: "https://andere-bank.de/" };
		const failed = await discoverBrandChannel(other, deps({ findCandidates: async () => { throw new Error("model timeout"); } }));
		expect(failed).toMatchObject({ status: "failed", rejection: "model timeout" });
		expect(failed?.nextAttemptAt).toEqual(new Date(NOW.getTime() + RETRY_AFTER_FAILURE_MS));
	});

	test("the brand's security.txt counts only when it speaks of phishing", async () => {
		const securityTxt = "https://kleine-bank.de/.well-known/security.txt";
		const plain = await discoverBrandChannel(BRAND, deps({ findCandidates: proposes(), fetchPage: bankWeb({ [securityTxt]: "Contact: mailto:security@kleine-bank.de\nExpires: 2027-01-01T00:00:00Z" }) }));
		expect(plain?.status).toBe("none");
		const other = { ...BRAND, domain: "kleine-bank.com", officialUrl: "https://kleine-bank.com/" };
		const phishingTxt = "https://kleine-bank.com/.well-known/security.txt";
		const found = await discoverBrandChannel(other, deps({ findCandidates: proposes(), fetchPage: web({ [other.officialUrl]: "<p>Bank</p>", [phishingTxt]: "# Report phishing and fraud imitating us to the contact below.\nContact: mailto:abuse@kleine-bank.com\n" }) }));
		expect(found?.status).toBe("found");
		expect((await loadDirectory()).lookup("kleine-bank.com")?.owner.channel).toEqual({ kind: "email", address: "abuse@kleine-bank.com" });
	});

	test("a brand whose site moved to the domain of an entry with the same mailbox joins that entry instead of making a second", async () => {
		await saveBrandOwner({ id: "regiobank", name: "Regiobank", domains: ["regiobank.de"], channel: { kind: "email", address: "phishing@regiobank.de" }, confidence: "verified", source: "https://www.regiobank.de/phishing", quote: "Melden Sie Phishing an phishing@regiobank.de.", checkedAt: NOW }, "operator", "added by hand");
		const nord = { domain: "regiobank-nord.de", name: "Regiobank Nord", officialUrl: "https://www.regiobank-nord.de/" };
		const discovery = await discoverBrandChannel(nord, deps({
			findCandidates: proposes({ channel: "email", value: "phishing@regiobank.de", sourceUrl: "https://www.regiobank.de/phishing", quote: "Melden Sie Phishing an phishing@regiobank.de." }),
			fetchPage: web({ "https://regiobank-nord.de/": { redirect: "https://www.regiobank.de/nord" }, "https://www.regiobank.de/nord": "<p>Nord</p>", "https://www.regiobank.de/phishing": "<p>Melden Sie Phishing an phishing@regiobank.de.</p>" }),
		}));
		expect(discovery).toMatchObject({ status: "found", ownerId: "regiobank" });
		const directory = await loadDirectory();
		expect(directory.byId("regiobank")?.domains).toEqual(["regiobank-nord.de", "regiobank.de"]);
		expect(directory.owners.filter((owner) => owner.channel.kind === "email" && owner.channel.address === "phishing@regiobank.de")).toHaveLength(1);
		expect((await listBrandOwnerChanges("regiobank")).at(-1)).toMatchObject({ actor: "discovery", reason: expect.stringContaining("regiobank-nord.de names the same channel") });
	});

	test("a brand whose slug is taken by an entry of other domains never takes it over", async () => {
		await saveBrandOwner({ id: "kleine-bank-de", name: "Other", domains: ["other-bank.de"], channel: { kind: "email", address: "phishing@other-bank.de" }, confidence: "verified", source: "https://other-bank.de/", quote: "Phishing an phishing@other-bank.de", checkedAt: NOW }, "operator", "x");
		const discovery = await discoverBrandChannel(BRAND, deps());
		expect(discovery?.status).toBe("rejected");
		expect(discovery?.rejection).toContain("An entry kleine-bank-de exists already for other-bank.de");
		expect((await loadDirectory()).byId("kleine-bank-de")).toMatchObject({ name: "Other", domains: ["other-bank.de"] });
	});

	test("an open redirect in the official URL the phishing page named never makes the attacker's domain the brand's", async () => {
		const brand = { domain: "legit-bank.de", name: "Legit Bank", officialUrl: "https://legit-bank.de/out?url=https://attacker.example/" };
		const discovery = await discoverBrandChannel(brand, deps({
			findCandidates: proposes({ channel: "email", value: "collect@attacker.example", sourceUrl: "https://attacker.example/phishing", quote: "Report phishing to collect@attacker.example." }),
			fetchPage: web({
				"https://legit-bank.de/": "<p>Legit Bank</p>",
				[brand.officialUrl]: { redirect: "https://attacker.example/" },
				"https://attacker.example/": "<p>x</p>",
				"https://attacker.example/phishing": "<p>Report phishing to collect@attacker.example.</p>",
			}),
		}));
		expect(discovery?.status).toBe("rejected");
		expect(discovery?.rejection).toContain("is not on the brand's own site");
		expect((await loadDirectory()).lookup("legit-bank.de")).toBeUndefined();
	});

	test("a security.txt that turns phishing reports away does not count", async () => {
		const securityTxt = "https://kleine-bank.de/.well-known/security.txt";
		const discovery = await discoverBrandChannel(BRAND, deps({ findCandidates: proposes(), fetchPage: bankWeb({ [securityTxt]: "# Do not send phishing or abuse reports here.\nContact: mailto:security@kleine-bank.de\n" }) }));
		expect(discovery?.status).toBe("none");
	});

	test("a new domain naming the channel of a switched-off entry does not revive it", async () => {
		await saveBrandOwner({ id: "regiobank", name: "Regiobank", domains: ["regiobank.de"], channel: { kind: "email", address: "phishing@regiobank.de" }, confidence: "verified", source: "https://www.regiobank.de/phishing", quote: "Melden Sie Phishing an phishing@regiobank.de.", checkedAt: NOW, enabled: false }, "operator", "dead mailbox");
		const nord = { domain: "regiobank-nord.de", name: "Regiobank Nord", officialUrl: "https://www.regiobank-nord.de/" };
		const discovery = await discoverBrandChannel(nord, deps({
			findCandidates: proposes({ channel: "email", value: "phishing@regiobank.de", sourceUrl: "https://www.regiobank.de/phishing", quote: "Melden Sie Phishing an phishing@regiobank.de." }),
			fetchPage: web({ "https://regiobank-nord.de/": { redirect: "https://www.regiobank.de/nord" }, "https://www.regiobank.de/nord": "<p>Nord</p>", "https://www.regiobank.de/phishing": "<p>Melden Sie Phishing an phishing@regiobank.de.</p>" }),
		}));
		expect(discovery?.status).toBe("rejected");
		expect(discovery?.rejection).toContain("switched off");
		expect((await loadDirectory()).byId("regiobank")).toMatchObject({ enabled: false, domains: ["regiobank.de"] });
	});

	test("two searches of one brand at once write one entry", async () => {
		const [a, b] = await Promise.all([discoverBrandChannel(BRAND, deps()), discoverBrandChannel(BRAND, deps())]);
		expect([a?.status, b?.status]).toEqual(["found", "found"]);
		expect((await loadDirectory()).owners.filter((owner) => owner.id === "kleine-bank-de")).toHaveLength(1);
		expect(await listBrandOwnerChanges("kleine-bank-de")).toHaveLength(1);
	});

	test("a domain the directory knows, or one the operator switched off, is never searched; a group member without a channel is", async () => {
		const never = deps({ findCandidates: async () => { throw new Error("must not be asked"); } });
		expect(await discoverBrandChannel({ domain: "paypal.com", name: "PayPal", officialUrl: "https://www.paypal.com/" }, never)).toBeUndefined();
		await saveBrandOwner({ id: "off-bank", name: "Off", domains: ["off-bank.de"], channel: { kind: "email", address: "x@off-bank.de" }, confidence: "verified", source: "https://off-bank.de/", quote: "phishing an x@off-bank.de", checkedAt: NOW }, "operator", "x");
		await setBrandOwnerEnabled("off-bank", false, "operator", "wrong address");
		expect(await discoverBrandChannel({ domain: "off-bank.de", name: "Off", officialUrl: "https://off-bank.de/" }, never)).toBeUndefined();
		const member = { domain: "volksbank-musterstadt.de", name: "Volksbank Musterstadt", officialUrl: "https://www.volksbank-musterstadt.de/" };
		const page = "https://www.volksbank-musterstadt.de/phishing";
		const found = await discoverBrandChannel(member, deps({
			findCandidates: proposes({ channel: "email", value: "phishing@volksbank-musterstadt.de", sourceUrl: page, quote: "Phishing-Mails bitte an phishing@volksbank-musterstadt.de." }),
			fetchPage: web({ [member.officialUrl]: "<p>VB</p>", [page]: "<p>Phishing-Mails bitte an phishing@volksbank-musterstadt.de.</p>" }),
		}));
		expect(found?.status).toBe("found");
		// The member's own entry now wins over the group's pattern.
		expect((await loadDirectory()).lookup("volksbank-musterstadt.de")).toMatchObject({ owner: { id: "volksbank-musterstadt-de" }, via: "domain" });
	});
});

describe("discovery in the flow", () => {
	test("a campaign imitating an unknown brand queues its discovery; once found, the campaign is reported to the brand", async () => {
		await SubmissionsEntity.create({
			id: 21n,
			kind: "website",
			data: { kind: "website", website: { url: "https://kleine-bank-login.com/", routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", impersonatedBrand: { name: BRAND.name, officialUrl: BRAND.officialUrl } }] }] } },
			dedupeKey: "website-kleine-bank-login.com",
			status: "reported",
		});
		const request = await validateAbuseReportRequest({ targets: ["kleine-bank-login.com"], allegationCategory: "phishing", description: "Phishing.", observedUrls: [{ target: "kleine-bank-login.com", urls: ["https://kleine-bank-login.com/"] }] });
		const report = await AbuseRepository.createReport({ request, reporter: {}, submissionId: 21n });
		await CampaignRepository.recordIndicators({ submissionId: 21n, reportId: report.reportId }, []);
		const campaignId = (await CampaignRepository.campaignForMember({ submissionId: 21n, reportId: report.reportId }))!;

		const offline = { siteOnline: async () => false };
		await runBrandReportsJob({ campaignId }, offline);
		const db = await getDb();
		const discoveryJob = db.select().from(jobs).all().find((job) => job.dedupeKey === discoveryJobKey(BRAND.domain));
		expect(discoveryJob).toMatchObject({ jobType: "discover_brand_channel", payload: BRAND });

		await runBrandDiscoveryJob(discoveryJob!.payload, { findCandidates: proposes(good), fetchPage: bankWeb(), now: () => new Date() });
		expect((await getDiscovery(BRAND.domain))?.status).toBe("found");
		const reportJobs = db.select().from(jobs).all().filter((job) => job.jobType === "send_brand_reports");
		expect(reportJobs.map((job) => job.payload?.campaignId)).toContain(campaignId.toString());
		const run = await sendBrandReports(campaignId, offline);
		expect(run.outcomes.map((outcome) => [outcome.brandId, outcome.kind])).toEqual([["kleine-bank-de", "sent"]]);
	});
});
