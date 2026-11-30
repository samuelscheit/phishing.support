import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { CampaignRepository } from "../../campaign/repository";
import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { submissions, type SubmissionStatus } from "../../db/schema";
import { useTemporaryDatabase } from "../../db/test_helpers";
import type { ImpersonatedBrand } from "../../website/brand";
import type { WebsiteSiteAssessment } from "../../website/types";
import { websiteSubmissionDedupeKey } from "../../submissions/website";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { analyzeKitSibling, isKitSiblingSeed, retiredKitHashes } from "./kit_job";
import { runQueuedVisits } from "../../website/visit_queue/test_helpers";

const CREDENTIAL_KIT: WebsiteSiteAssessment[] = [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in" }];

async function websiteCase(id: bigint, domain: string, options: { source?: string; siteAssessments?: WebsiteSiteAssessment[] } = {}) {
	await SubmissionsEntity.create({
		id,
		kind: "website",
		data: { kind: "website", website: { url: `https://${domain}/`, ...(options.siteAssessments ? { routes: [{ hops: [], siteAssessments: options.siteAssessments }] } : {}) } },
		dedupeKey: `website-${domain}`,
		status: "reported",
		source: options.source ?? `https://${domain}/`,
	});
	const request = await validateAbuseReportRequest({
		targets: [domain],
		allegationCategory: "phishing",
		description: "Confirmed credential phishing.",
		observedUrls: [{ target: domain, urls: [`https://${domain}/`] }],
	});
	return AbuseRepository.createReport({ request, reporter: { reporterCountry: "DE" }, submissionId: id });
}

describe("kit sibling jobs", () => {
	useTemporaryDatabase();

	test("only an original, classifier-confirmed phishing or malware kit seeds a search", async () => {
		const cases = {
			credential: await websiteCase(420000000000000001n, "login.example.com", { siteAssessments: CREDENTIAL_KIT }),
			payment: await websiteCase(420000000000000002n, "pay.example.com", { siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "payment_fraud" }] }),
			// A malware kit, such as an exploit loader on many lure domains (production case 377486973465530391).
			malware: await websiteCase(420000000000000003n, "update.example.com", { siteAssessments: [{ hopIndex: 0, finding: "malware" }] }),
			unconfirmed: await websiteCase(420000000000000009n, "maybe.example.com", { siteAssessments: [{ hopIndex: 0, finding: "insufficient_evidence" }] }),
			malwareSibling: await websiteCase(420000000000000010n, "lure.example.com", { source: "kit-sibling:420000000000000003:1", siteAssessments: [{ hopIndex: 0, finding: "malware" }] }),
			// A report migrated from the old pipeline never had a classifier verdict (the gambling site that spread to 80 casinos).
			migrated: await websiteCase(420000000000000004n, "casino.example.com"),
			sibling: await websiteCase(420000000000000005n, "sibling.example.com", { source: "kit-sibling:420000000000000001:1", siteAssessments: CREDENTIAL_KIT }),
			originSibling: await websiteCase(420000000000000006n, "origin.example.com", { source: "origin-sibling:420000000000000001:1", siteAssessments: CREDENTIAL_KIT }),
			// A redirector watch's visit is a case of its own whose chain may reach the kit: an original report.
			watched: await websiteCase(420000000000000007n, "final.example.com", { source: "redirector-watch:1", siteAssessments: CREDENTIAL_KIT }),
		};
		const seeds = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([name, report]) => {
			const reportRow = (await AbuseRepository.getReport(report.reportId))!;
			return [name, await isKitSiblingSeed(reportRow.submissionId!)];
		})));
		expect(seeds).toEqual({
			credential: true,
			payment: true,
			malware: true,
			unconfirmed: false,
			malwareSibling: false,
			migrated: false,
			sibling: false,
			originSibling: false,
			watched: true,
		});
	});

	test("runs a sibling's analysis to completion inside its job, as a case that never seeds a search", async () => {
		const report = await websiteCase(420000000000000011n, "kit.example.com", { siteAssessments: CREDENTIAL_KIT });
		const started: Array<{ url: string; submissionId: bigint }> = [];
		const submissionId = await analyzeKitSibling({ reportId: report.reportId, url: "https://one.example.net/login" });
		// Creating the case starts nothing; the visit queue runs it.
		expect(started).toEqual([]);
		await runQueuedVisits(async (options) => {
			started.push({ url: options.url, submissionId: options.submissionId });
			return options.submissionId;
		});
		expect(started).toEqual([{ url: "https://one.example.net/login", submissionId: submissionId! }]);
		const created = (await SubmissionsEntity.get(submissionId!))!;
		expect(created.source).toBe(`kit-sibling:420000000000000011:${report.reportId.toString()}`);
		expect(created.reporterCountry).toBe("DE");
		expect(await isKitSiblingSeed(submissionId!)).toBe(false);
	});
});

const brandedKit = (...brands: ImpersonatedBrand[]): WebsiteSiteAssessment[] => brands.map((impersonatedBrand, hopIndex) => ({ hopIndex, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Sign in", impersonatedBrand }));
const AWS = { name: "AWS", officialUrl: "https://aws.amazon.com/" };
const XOPS = { name: "XOPS", officialUrl: "https://xops.io/" };

describe("kit file retirement", () => {
	useTemporaryDatabase();
	let nextId = 430000000000000000n;
	const LODASH = "1".repeat(64);

	/** An original case whose kit was searched: its report seeds the sibling analyses. */
	const seed = async (label: string, siteAssessments: WebsiteSiteAssessment[]) => {
		const id = (nextId += 1n);
		return (await websiteCase(id, `${label}-${id.toString()}.com`, { siteAssessments })).reportId;
	};

	/** A site a kit file's search found for `seedReport`, analyzed to `status` with these verdicts. */
	async function found(seedReport: bigint, domain: string, status: SubmissionStatus, options: { siteAssessments?: WebsiteSiteAssessment[]; retracted?: boolean; hashes?: string[] } = {}) {
		const url = `https://${domain}/`;
		const id = (nextId += 1n);
		await SubmissionsEntity.create({ id, kind: "website", data: { kind: "website", website: { url, ...(options.siteAssessments ? { routes: [{ hops: [], siteAssessments: options.siteAssessments }] } : {}) } }, dedupeKey: websiteSubmissionDedupeKey(url), status, source: `kit-sibling:x:${seedReport.toString()}` });
		if (options.retracted) await (await getDb()).update(submissions).set({ verdictOverride: { verdict: "benign", reason: "The brand's own site.", at: "2026-11-30T00:00:00.000Z" } }).where(eq(submissions.id, id)).run();
		await foundAgain(seedReport, domain, options.hashes);
	}
	/** Another seed's search found a site that has its case already. */
	const foundAgain = (seedReport: bigint, domain: string, hashes = [LODASH]) => CampaignRepository.recordKitSiblingFinds(seedReport, [{ site: websiteSubmissionDedupeKey(`https://${domain}/`), hashes }]);
	const harmlessSites = async (seedReport: bigint, prefix: string, count: number) => {
		for (let index = 0; index < count; index += 1) await found(seedReport, `${prefix}-${index}.example.net`, "invalid");
	};
	const isRetired = async (hash = LODASH) => (await retiredKitHashes([hash])).has(hash);

	test("incident 2026-11-30: an AWS kit's lodash chunk found 7 harmless sites, then one reported for XOPS: the 8th retires it", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		await harmlessSites(aws, "harmless", 7);
		expect(await isRetired()).toBe(false);
		await found(aws, "login.alpha.xpops.example", "reported", { siteAssessments: brandedKit(XOPS) });
		expect(await isRetired()).toBe(true);
	});

	test("a site reported for the seed's brand confirms the file, by official domain or by name", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		await harmlessSites(aws, "same", 9);
		// Another name, the same registrable domain: Amazon's AWS console.
		await found(aws, "aws-console.example", "reported", { siteAssessments: brandedKit({ name: "Amazon Web Services", officialUrl: "https://console.aws.amazon.com/" }) });
		expect(await isRetired()).toBe(false);

		const NAMED = "2".repeat(64);
		const meta = await seed("meta-verify", brandedKit({ name: "Meta", officialUrl: "https://www.facebook.com/" }));
		await harmlessSites(meta, "named", 0);
		for (let index = 0; index < 8; index += 1) await found(meta, `named-${index}.example.net`, "invalid", { hashes: [NAMED] });
		// The same name in another spelling with another official address.
		await found(meta, "meta-support.example", "reported", { siteAssessments: brandedKit({ name: " META ", officialUrl: "https://about.meta.com/" }), hashes: [NAMED] });
		expect(await isRetired(NAMED)).toBe(false);
	});

	test("a seed naming several brands is confirmed by a site reported for any of them", async () => {
		const microsoft = await seed("office-docs", brandedKit({ name: "Microsoft", officialUrl: "https://www.microsoft.com/" }, { name: "DocuSign", officialUrl: "https://www.docusign.com/" }));
		await harmlessSites(microsoft, "multi", 8);
		expect(await isRetired()).toBe(true);
		await found(microsoft, "docusign-review.example", "reported", { siteAssessments: brandedKit({ name: "Docusign", officialUrl: "https://docusign.net/" }) });
		expect(await isRetired()).toBe(false);
	});

	test("a site whose verdict names several brands confirms when one of them is the seed's", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		await harmlessSites(aws, "several", 8);
		await found(aws, "mixed-brands.example", "reported", { siteAssessments: brandedKit(XOPS, { name: "Amazon", officialUrl: "https://www.amazon.com/" }) });
		expect(await isRetired()).toBe(false);
	});

	test("a seed naming no brand keeps today's rule: any reported site confirms, branded or not", async () => {
		// A generic webmail kit legitimately turns up as Sunrise and UPC pages.
		const webmail = await seed("microsoftoutlook.flazio", [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", evidenceQuote: "Webmail login" }]);
		await harmlessSites(webmail, "webmail", 8);
		await found(webmail, "sunrise-mail.example", "reported", { siteAssessments: brandedKit({ name: "Sunrise", officialUrl: "https://www.sunrise.ch/" }) });
		expect(await isRetired()).toBe(false);

		const LOADER = "3".repeat(64);
		const malware = await seed("update-browser", [{ hopIndex: 0, finding: "malware" }]);
		for (let index = 0; index < 8; index += 1) await found(malware, `lure-${index}.example.net`, "invalid", { hashes: [LOADER] });
		await found(malware, "lure-live.example", "reported", { siteAssessments: [{ hopIndex: 0, finding: "malware" }], hashes: [LOADER] });
		expect(await isRetired(LOADER)).toBe(false);
	});

	test("a reported site naming no brand never confirms a branded seed's file", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		await harmlessSites(aws, "brandless", 7);
		await found(aws, "malware-lure.example", "reported", { siteAssessments: [{ hopIndex: 0, finding: "malware" }] });
		expect(await isRetired()).toBe(true);
	});

	test("a retracted case never confirms, even for the seed's brand, and counts as harmless", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		await harmlessSites(aws, "retracted", 6);
		await found(aws, "aws-retracted.example", "retracted", { siteAssessments: brandedKit(AWS), retracted: true });
		expect(await isRetired()).toBe(false);
		// An operator's override on a case still marked reported is a retraction too.
		await found(aws, "aws-overridden.example", "reported", { siteAssessments: brandedKit(AWS), retracted: true });
		expect(await isRetired()).toBe(true);

		// The same for a seed naming no brand.
		const OPEN = "4".repeat(64);
		const brandless = await seed("webmail-kit", CREDENTIAL_KIT);
		for (let index = 0; index < 7; index += 1) await found(brandless, `open-${index}.example.net`, "invalid", { hashes: [OPEN] });
		await found(brandless, "open-retracted.example", "retracted", { siteAssessments: CREDENTIAL_KIT, retracted: true, hashes: [OPEN] });
		expect(await isRetired(OPEN)).toBe(true);
	});

	test("sites not yet judged say nothing, and one confirmed site keeps the file however many harmless ones follow", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		for (const status of ["queued", "running", "failed", "collected"] as const) await found(aws, `pending-${status}.example`, status, { siteAssessments: brandedKit(XOPS) });
		await harmlessSites(aws, "pending", 7);
		expect(await isRetired()).toBe(false);
		await found(aws, "aws-real.example", "reported", { siteAssessments: brandedKit(AWS) });
		await harmlessSites(aws, "after", 10);
		expect(await isRetired()).toBe(false);
	});

	test("each found site is judged against the seed whose search found it", async () => {
		const SHARED_FILE = "5".repeat(64);
		const aws = await seed("awsamzon", brandedKit(AWS));
		const xops = await seed("xops-kit", brandedKit(XOPS));
		for (let index = 0; index < 7; index += 1) await found(aws, `cross-${index}.example.net`, "invalid", { hashes: [SHARED_FILE] });
		// XOPS is the other seed's brand: it confirms the file for that seed's search, not for AWS's.
		await found(aws, "xops-for-aws.example", "reported", { siteAssessments: brandedKit(XOPS), hashes: [SHARED_FILE] });
		expect(await isRetired(SHARED_FILE)).toBe(true);
		await found(xops, "xops-for-xops.example", "reported", { siteAssessments: brandedKit(XOPS), hashes: [SHARED_FILE] });
		expect(await isRetired(SHARED_FILE)).toBe(false);
	});

	test("one site found by two seeds' searches is judged against each seed: the seed it names confirms the file", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		const xops = await seed("xops-kit", brandedKit(XOPS));
		await harmlessSites(aws, "two-seeds", 7);
		await found(aws, "login.alpha.xpops.example", "reported", { siteAssessments: brandedKit(XOPS) });
		expect(await isRetired()).toBe(true);
		// XOPS's own search finds the same site through the same file: it is that kit's copy after all.
		await foundAgain(xops, "login.alpha.xpops.example");
		expect(await isRetired()).toBe(false);
	});

	test("a harmless site found by several seeds counts once", async () => {
		const aws = await seed("awsamzon", brandedKit(AWS));
		const other = await seed("other-aws", brandedKit(AWS));
		await harmlessSites(aws, "once", 7);
		for (let index = 0; index < 7; index += 1) await foundAgain(other, `once-${index}.example.net`);
		expect(await isRetired()).toBe(false);
		await found(other, "once-7.example.net", "invalid");
		expect(await isRetired()).toBe(true);
	});
});
