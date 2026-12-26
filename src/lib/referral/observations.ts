import { memberKey, sitePages, type CampaignSiteGroup } from "../campaign/members";
import type { CampaignMemberView } from "../campaign/repository";
import type { CampaignIndicator } from "../campaign/schema";
import type { Submission } from "../db/schema";
import { chainHopBodyFileName, visitEvidenceFileNames, websiteCaptureFileNames } from "../website/visit/capture_files";
import type { DossierDependencies, DossierSite } from "./dossier";

export type DossierEvidenceFile = { artifactId: string; name: string; kind: string; sha256: string; size: number; archivedAt?: string };
type Indicator = Pick<CampaignIndicator, "kind" | "value" | "links" | "evidence">;

/** A single case's observation. Creation, capture and indicator recording can happen at different times. */
export type DossierObservation = {
	key: string;
	submissionId: string;
	reportId: string;
	url: string;
	caseCreatedAt: string;
	artifactIds: string[];
	indicators: Array<Indicator & { recordedAt: string }>;
};

const EVIDENCE_KINDS = new Set(["website_mhtml", "website_png", "website_hop_body", "website_evidence"]);
export const indicatorKey = ({ kind, value }: Pick<Indicator, "kind" | "value">) => `${kind}:${value}`;

/** Page captures belong to their own site. The route's visit log and hop bodies are shared context in its manifests. */
function evidenceNames(member: CampaignMemberView, submission: Submission | undefined): Set<string> | undefined {
	if (submission?.data.kind !== "website") return;
	const website = submission.data.website;
	const pages = sitePages(website, member.site);
	if (!pages) return;
	if (member.page) pages.push(member.page);
	const names = new Set(pages.flatMap((page) => Object.values(websiteCaptureFileNames(page))));
	for (const route of new Set(pages.map((page) => page.route))) {
		for (const name of Object.values(visitEvidenceFileNames(route))) names.add(name);
		for (const hop of website.routes?.[route]?.hops ?? []) names.add(chainHopBodyFileName(route, hop.index));
	}
	return names;
}

/** Keep every case's own observations and file IDs. Only the site summary combines equivalent indicators. */
export async function siteObservations(
	group: CampaignSiteGroup<CampaignMemberView>,
	{ loadSubmission, listArtifacts }: Required<Pick<DossierDependencies, "loadSubmission" | "listArtifacts">>,
) {
	const observations: DossierObservation[] = [];
	const files = new Map<string, DossierEvidenceFile>();
	const indicators = new Map<string, Indicator>();
	const ordered = [group.primary, ...group.members.filter((member) => member !== group.primary)];
	for (const member of ordered) {
		const names = evidenceNames(member, await loadSubmission(member.submissionId));
		const artifacts = (await listArtifacts(member.submissionId))
			.filter((artifact) => EVIDENCE_KINDS.has(artifact.kind) && artifact.sha256 && (!names || names.has(artifact.name ?? "")))
			.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "") || (a.id > b.id ? -1 : 1));
		for (const artifact of artifacts) {
			const artifactId = artifact.id.toString();
			files.set(artifactId, {
				artifactId,
				name: artifact.name ?? `artifact-${artifactId}`,
				kind: artifact.kind,
				sha256: artifact.sha256!,
				size: artifact.size ?? 0,
				...(artifact.archivedAt ? { archivedAt: artifact.archivedAt.toISOString() } : {}),
			});
		}
		const recorded = member.indicators.map(({ kind, value, links, evidence, createdAt }) => {
			const indicator = { kind, value, links, evidence };
			const key = indicatorKey(indicator);
			const existing = indicators.get(key);
			if (!existing || (!existing.links && links)) indicators.set(key, indicator);
			return { ...indicator, recordedAt: createdAt.toISOString() };
		});
		observations.push({
			key: memberKey(member),
			submissionId: member.submissionId.toString(),
			reportId: member.reportId.toString(),
			url: member.url,
			caseCreatedAt: member.createdAt.toISOString(),
			artifactIds: artifacts.map((artifact) => artifact.id.toString()),
			indicators: recorded,
		});
	}
	return {
		observations,
		memberKeys: observations.map((entry) => entry.key),
		evidence: [...files.values()],
		indicators: [...indicators.values()],
	};
}

/** The illustrated walkthrough must never combine screenshots from different visits. */
export function representativeEvidence(site: Pick<DossierSite, "observations" | "evidence">) {
	const observation = site.observations.find((entry) => entry.artifactIds.length);
	if (!observation) return site.evidence;
	const ids = new Set(observation.artifactIds);
	return site.evidence.filter((file) => ids.has(file.artifactId));
}

/** One indicator can be supported by several dated captures of a single site. */
export function indicatorSources(sites: readonly DossierSite[]) {
	const sources = new Map<string, DossierObservation[]>();
	for (const site of sites) {
		for (const observation of site.observations) {
			for (const indicator of observation.indicators) {
				const key = indicatorKey(indicator);
				const entries = sources.get(key);
				if (entries) entries.push(observation);
				else sources.set(key, [observation]);
			}
		}
	}
	return sources;
}

/** Resolve each evidence file to the observation it came from. */
export function artifactSources(site: Pick<DossierSite, "observations">) {
	return new Map(site.observations.flatMap((source) => source.artifactIds.map((id) => [id, source] as const)));
}
