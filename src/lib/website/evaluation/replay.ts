import { z } from "zod";

import { isMultiTenantHost, isSameOwnedSite, siteOf } from "../../network/registered_domain";
import { canonicalHost } from "../../network/url";
import { hashStableJson } from "../../util/hash";
import { brandOwnSiteVerdict, isTenantEndpoint } from "../analysis/brand_affiliation";
import { validateWebsiteSiteClassification } from "../analysis/classification";
import { disputedSignIn } from "../analysis/ownership_decision";
import { chainSiteAssessments, reportableWebsiteHop } from "../info/report_hops";
import { websiteSite } from "../info/site";
import { provenLures } from "../visit/lures";

const address = z.url({ protocol: /^https?$/ });
const targets = z.strictObject({ report: z.array(address), review: z.array(address) });
const page = z.strictObject({
	url: address, text: z.string(), html: z.string(), hasScreenshot: z.boolean().optional(),
	answer: z.record(z.string(), z.unknown()), officialUrl: address.optional(),
	ownership: z.enum(["verified", "inconclusive", "unavailable"]).optional(),
	dataSent: z.array(z.strictObject({
		url: address, method: z.string(), sameSite: z.boolean(),
		fields: z.array(z.enum(["email", "password", "phone", "cardNumber", "oneTimeCode"])),
	})).optional(),
});
const reviewedCase = z.strictObject({
	id: z.string().min(1), campaign: z.string().min(1), split: z.enum(["development", "evaluation"]),
	source: z.enum(["confirmed", "withdrawn", "unreported"]), rationale: z.string().min(1),
	pages: z.array(page).min(1), expected: targets,
	firstReportMs: z.int().nonnegative().optional(),
});

export type ReviewedCase = z.infer<typeof reviewedCase>;
type Targets = z.infer<typeof targets>;
const candidateBatch = z.array(z.strictObject({
	id: z.string().min(1), answers: z.array(page.shape.answer), firstReportMs: reviewedCase.shape.firstReportMs,
}));

export type EvaluationOptions = {
	split?: ReviewedCase["split"];
	/** Number of unreported controls to draw, ranked by a stable seed rather than input order. */
	unreportedSample?: number;
	seed?: string;
	/** Previously recorded answers. When supplied every selected case must have its own answers. */
	candidate?: unknown;
};

function selectCases(input: unknown, options: EvaluationOptions): ReviewedCase[] {
	const records = z.array(reviewedCase).min(1).parse(input);
	const ids = new Set<string>();
	const campaigns = new Map<string, ReviewedCase["split"]>();
	for (const { id, campaign, split, pages, expected } of records) {
		if (ids.has(id)) throw new Error(`Duplicate case ${id}.`);
		ids.add(id);
		if (campaigns.has(campaign) && campaigns.get(campaign) !== split) throw new Error(`Campaign ${campaign} is present in both splits.`);
		campaigns.set(campaign, split);
		if (new Set(pages.map((capture) => websiteSite(capture.url))).size !== pages.length) throw new Error(`Case ${id} must contain one judged page per site.`);
		const targets = [...expected.report, ...expected.review];
		if (targets.length !== new Set(targets).size || targets.some((url) => !pages.some((capture) => capture.url === url))) {
			throw new Error(`Case ${id} must label each target once and reference an exact captured URL.`);
		}
	}
	const selected = records.filter((row) => !options.split || row.split === options.split);
	const count = options.unreportedSample;
	if (count === undefined) return selected;
	if (!Number.isSafeInteger(count) || count < 0) throw new Error("The number of unreported controls must be a nonnegative integer.");
	const ranked = selected.filter((item) => item.source === "unreported")
		.map((item) => ({ item, rank: hashStableJson([options.seed ?? "reviewed-v1", item.id]) }))
		.sort((a, b) => a.rank.localeCompare(b.rank));
	return [...selected.filter((item) => item.source !== "unreported"), ...ranked.slice(0, count).map(({ item }) => item)];
}

function applyAnswers(records: ReviewedCase[], input: unknown): ReviewedCase[] {
	const batch = candidateBatch.parse(input);
	const byId = new Map(batch.map((entry) => [entry.id, entry]));
	if (byId.size !== batch.length) throw new Error("Duplicate candidate case IDs.");
	return records.map((item) => {
		const entry = byId.get(item.id);
		if (!entry) throw new Error(`Missing candidate for case ${item.id}.`);
		if (entry.answers.length !== item.pages.length) throw new Error(`Expected ${item.pages.length} answers for case ${item.id}.`);
		return { ...item, firstReportMs: entry.firstReportMs, pages: item.pages.map((capture, index) => ({ ...capture, answer: entry.answers[index]! })) };
	});
}

function canonicalOrigin(url: string): string {
	const parsed = new URL(url);
	return `${parsed.protocol}//${canonicalHost(parsed.hostname)}${parsed.port ? `:${parsed.port}` : ""}/`;
}

/** Replay captured evidence only. The ownership lookup is a closed table, with no network fallback. */
async function replay(item: ReviewedCase): Promise<Targets> {
	const hops = item.pages.map(({ url }, index) => ({ index, url, hostname: new URL(url).hostname, status: 200, contentCaptured: true }));
	const verdicts = new Map<string, { position: number; judgedHopIndex: number; classification: ReturnType<typeof validateWebsiteSiteClassification> }>();
	for (const [position, capture] of item.pages.entries()) {
		const proposed = validateWebsiteSiteClassification(capture.answer, capture);
		const officialUrl = capture.officialUrl ? canonicalOrigin(capture.officialUrl) : undefined;
		const pageHost = canonicalHost(hops[position]!.hostname);
		const classification = await brandOwnSiteVerdict(proposed, capture.url, capture.dataSent ?? [], async (rawHost, brand, options) => {
			const host = canonicalHost(rawHost);
			const brandOrigin = canonicalOrigin(brand.officialUrl);
			if (options?.endpoint) {
				const officialHost = canonicalHost(new URL(brand.officialUrl).hostname);
				if (brandOrigin !== officialUrl || capture.ownership === "unavailable") return undefined;
				if (isTenantEndpoint(host) || isMultiTenantHost(host) || isMultiTenantHost(officialHost)) return undefined;
				if (isSameOwnedSite(host, officialHost)) {
					return { signal: "same_site", evidence: `it is on ${siteOf(officialHost).site}, the brand's own domain` };
				}
				return undefined;
			}
			if (host !== pageHost) return undefined;
			if (brandOrigin !== officialUrl || capture.ownership === "unavailable") return "unavailable";
			return capture.ownership === "verified" ? { signal: "backlink", evidence: "confirmed in the reviewed capture" } : undefined;
		});
		verdicts.set(websiteSite(capture.url), { position, judgedHopIndex: position, classification });
	}
	const judged = provenLures(verdicts, item.pages);
	const assessments = chainSiteAssessments(hops, judged);
	const actual: Targets = { report: [], review: [] };
	for (const { position, classification } of judged.values()) {
		const capture = item.pages[position]!;
		const hop = reportableWebsiteHop(hops, assessments, { url: capture.url, text: Buffer.from(capture.text) });
		if (!hop) continue;
		if (disputedSignIn(classification, hop.url, capture.dataSent ?? [])) actual.review.push(hop.url);
		else actual.report.push(hop.url);
	}
	return actual;
}

function subtract(targets: string[], exclude: string[]): string[] {
	return targets.filter((target) => !exclude.includes(target));
}

/** Counts are for this reviewed set. A first-report time must be measured and supplied, never inferred from replay speed. */
export async function replayDecisions(input: unknown, options: EvaluationOptions = {}) {
	const selected = selectCases(input, options);
	if (!selected.length) throw new Error("No reviewed cases selected.");
	const records = options.candidate === undefined ? selected : applyAnswers(selected, options.candidate);
	const cases = [];
	const durations: number[] = [];
	const bySource = { confirmed: 0, withdrawn: 0, unreported: 0 };
	for (const item of records) {
		const actual = await replay(item);
		const expected = item.expected;
		const wrong = subtract(actual.report, expected.report);
		const missed = subtract(expected.report, actual.report);
		const reviewChanged = subtract(actual.review, expected.review).length + subtract(expected.review, actual.review).length > 0;
		bySource[item.source]++;
		if (actual.report.length && item.firstReportMs !== undefined) durations.push(item.firstReportMs);
		cases.push({ id: item.id, split: item.split, source: item.source, expected, actual, wrong, missed, reviewChanged, matched: !wrong.length && !missed.length && !reviewChanged });
	}
	durations.sort((a, b) => a - b);
	const mid = Math.floor(durations.length / 2);
	const median = !durations.length ? null : durations.length % 2 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2;
	const totals = {
		cases: cases.length, reportedTargets: cases.reduce((n, item) => n + item.actual.report.length, 0),
		reviewTargets: cases.reduce((n, item) => n + item.actual.review.length, 0),
		incorrectCases: cases.filter((item) => !item.matched).length,
		wrongTargets: cases.reduce((n, item) => n + item.wrong.length, 0),
		missedTargets: cases.reduce((n, item) => n + item.missed.length, 0),
		firstReportMs: { count: durations.length, median },
	};
	return { totals, bySource, cases };
}
