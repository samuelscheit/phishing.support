import { SubmissionsEntity } from "../../db/entities/submissions";
import { CampaignRepository } from "../../campaign/repository";
import { routeSiteAssessments } from "../../website/routes";
import { isSameBrand, phishingBrands, type ImpersonatedBrand } from "../../website/brand";
import { createWebsiteSubmission } from "../../submissions/website";
import { fairKeyOfCaseId } from "../../website/visit_queue/queue";
import { normalizePublicHttpUrl } from "../security/security";
import { AbuseRepository } from "../repository";
import { throwIfAborted } from "../worker/shared";

/** Submission sources created by kit discovery itself; they never seed another round. */
const SIBLING_SOURCE = /^(?:kit|origin)-sibling:/;
/** Findings whose kit is worth finding elsewhere: a credential or payment kit, or a malware kit such as an exploit loader. */
const SEED_FINDINGS = new Set(["phishing", "malware"]);

/**
 * Only a page our classifier confirmed as a phishing or malware kit may seed
 * a search, and never a site that was itself found by one. Without this a
 * search from a sibling found its own siblings, and every shared file pulled
 * in more unrelated sites.
 */
export async function isKitSiblingSeed(submissionId: bigint): Promise<boolean> {
	const submission = await SubmissionsEntity.get(submissionId);
	if (submission?.data.kind !== "website" || SIBLING_SOURCE.test(submission.source ?? "")) return false;
	return routeSiteAssessments(submission.data.website).some(({ finding }) => SEED_FINDINGS.has(finding));
}

/**
 * Sites a kit file found that the analysis judged harmless, with none
 * confirmed, after which the file is retired: it is a platform's or a
 * framework's (a Next.js chunk on two dozen unrelated sites), not a kit's.
 * A kit's own file finds some sites already taken down or cloaked, so it
 * takes several harmless ones in a row; a single confirmed site keeps it.
 */
const RETIRE_AFTER_HARMLESS = 8;

type Submission = NonNullable<Awaited<ReturnType<typeof SubmissionsEntity.get>>>;

/** The brands the phishing verdicts of the case behind a report name; none when the report has no website case. */
async function seedBrands(reportId: bigint): Promise<ImpersonatedBrand[]> {
	const report = await AbuseRepository.getReport(reportId);
	const seed = report?.submissionId ? await SubmissionsEntity.get(report.submissionId) : undefined;
	return seed?.data.kind === "website" ? phishingBrands(seed.data.website) : [];
}

/**
 * What a found site's case says about the kit file that found it. A site
 * reported as phishing for the brand the seed's kit imitates confirms the
 * file; one reported for another brand is a different kit that happens to
 * share the file (a framework chunk), so it counts as harmless, as does a
 * site judged harmless or a report an operator retracted. A seed that names
 * no brand (malware, a scam, a generic webmail kit) is confirmed by any
 * reported site. A site still open, failed or never opened says nothing.
 */
function siblingVerdict(sibling: Submission, brands: readonly ImpersonatedBrand[]): "confirmed" | "harmless" | undefined {
	if (sibling.status === "invalid" || sibling.status === "retracted" || sibling.verdictOverride) return "harmless";
	if (sibling.status !== "reported") return undefined;
	if (!brands.length) return "confirmed";
	const named = sibling.data.kind === "website" ? phishingBrands(sibling.data.website) : [];
	return named.some((brand) => brands.some((seed) => isSameBrand(brand, seed))) ? "confirmed" : "harmless";
}

/**
 * Of these kit files, those whose found sites so far were all harmless
 * (`RETIRE_AFTER_HARMLESS` distinct sites, `siblingVerdict`). A site found
 * by several seeds' searches is judged against each: one seed it confirms
 * keeps the file.
 */
export async function retiredKitHashes(hashes: readonly string[]): Promise<Set<string>> {
	const retired = new Set<string>();
	const cases = new Map<string, Submission | undefined>();
	const brandsBySeed = new Map<bigint, ImpersonatedBrand[]>();
	const verdicts = new Map<string, ReturnType<typeof siblingVerdict>>();
	const verdictOf = async (site: string, reportId: bigint) => {
		const key = `${reportId.toString()} ${site}`;
		if (verdicts.has(key)) return verdicts.get(key);
		if (!cases.has(site)) {
			const id = await SubmissionsEntity.findIdByDedupeKey(site);
			cases.set(site, id === undefined ? undefined : await SubmissionsEntity.get(id));
		}
		const sibling = cases.get(site);
		if (sibling && !brandsBySeed.has(reportId)) brandsBySeed.set(reportId, await seedBrands(reportId));
		const verdict = sibling ? siblingVerdict(sibling, brandsBySeed.get(reportId)!) : undefined;
		verdicts.set(key, verdict);
		return verdict;
	};
	for (const hash of new Set(hashes)) {
		const harmless = new Set<string>();
		let confirmed = false;
		for (const { site, reportId } of await CampaignRepository.listKitSiblingFinds(hash)) {
			const verdict = await verdictOf(site, reportId);
			if (verdict === "confirmed") {
				confirmed = true;
				break;
			}
			if (verdict === "harmless") harmless.add(site);
		}
		if (!confirmed && harmless.size >= RETIRE_AFTER_HARMLESS) retired.add(hash);
	}
	return retired;
}

/**
 * Open a case for a kit sibling; its visit waits in the visit queue under
 * the share of the case whose kit found it. A site found only through kit
 * files retired since it was queued is not opened.
 */
export async function analyzeKitSibling(params: { reportId: bigint; url: unknown; hashes?: unknown; signal?: AbortSignal }): Promise<bigint | undefined> {
	const report = await AbuseRepository.getReport(params.reportId);
	if (!report?.submissionId || typeof params.url !== "string") return undefined;
	const url = normalizePublicHttpUrl(params.url);
	if (!url) throw new Error("Kit sibling job contains an invalid public URL.");
	const hashes = Array.isArray(params.hashes) ? params.hashes.filter((hash): hash is string => typeof hash === "string") : [];
	if (hashes.length) {
		const retired = await retiredKitHashes(hashes);
		if (hashes.every((hash) => retired.has(hash))) {
			await AbuseRepository.appendEvent({ reportId: report.id, eventType: "kit_siblings.skipped", data: { url, retiredHashes: hashes } });
			return undefined;
		}
	}
	throwIfAborted(params.signal);
	const { id } = await createWebsiteSubmission({
		url,
		source: `kit-sibling:${report.submissionId.toString()}:${report.id.toString()}`,
		reporterIp: report.requesterIp ?? undefined,
		reporterCountry: report.requesterCountry ?? undefined,
		reporterHeaders: report.requesterHeaders ?? undefined,
		fairKey: await fairKeyOfCaseId(report.submissionId),
	});
	return id;
}
