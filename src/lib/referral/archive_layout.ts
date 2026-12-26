import sanitizeFilename from "sanitize-filename";

import { csv } from "../util/csv";
import type { DossierSite } from "./dossier";
import { indicatorKey, type DossierEvidenceFile } from "./observations";

/** Plan paths before writing the ZIP so the index names the exact files the stream writes. */
export function archiveSite(site: DossierSite, index: number) {
	const folder = `evidence/${String(index + 1).padStart(3, "0")}-${sanitizeFilename(site.host) || site.submissionId}`;
	const folders = new Map<string, string>();
	if (site.observations.length > 1) {
		for (const source of site.observations) {
			const directory = `${folder}/case-${source.submissionId}-${source.reportId}`;
			for (const id of source.artifactIds) folders.set(id, directory);
		}
	}
	const files = new Map<string, { file: DossierEvidenceFile; path: string }>();
	const used = new Set([`${folder}/analysis.txt`, `${folder}/correspondence`].map((path) => path.toLowerCase()));
	// Newest capture keeps the original name. Different cases keep independent manifests.
	for (const file of [...site.evidence].sort((a, b) => BigInt(a.artifactId) > BigInt(b.artifactId) ? -1 : 1)) {
		const directory = folders.get(file.artifactId) ?? folder;
		const name = sanitizeFilename(file.name) || file.artifactId;
		let path = `${directory}/${name}`;
		let suffix = 0;
		while (used.has(path.toLowerCase())) {
			const tag = `.${file.artifactId}${suffix ? `-${suffix}` : ""}`;
			path = `${directory}/${name.replace(/(\.[^.]*)?$/, (ext) => tag + ext)}`;
			suffix++;
		}
		used.add(path.toLowerCase());
		files.set(file.artifactId, { file, path });
	}
	return { site, folder, files };
}

/** One row per case observation, even if it has no retained capture. All times are explicitly identified. */
export function observationsCsv(layout: readonly ReturnType<typeof archiveSite>[]): string {
	return csv([
		["Observation", "Case", "Report", "Case opened (UTC)", "Observed URL", "Indicators and recording dates (UTC)", "Evidence paths, capture dates (UTC) and SHA-256"],
		...layout.flatMap(({ site, files }) => site.observations.map((observation) => [
			observation.key,
			observation.submissionId,
			observation.reportId,
			observation.caseCreatedAt,
			observation.url,
			observation.indicators.map((indicator) => `${indicatorKey(indicator)} ${indicator.recordedAt}`).join(" | "),
			observation.artifactIds.map((id) => {
				const entry = files.get(id);
				return entry ? [entry.path, entry.file.archivedAt, entry.file.sha256].filter(Boolean).join(" ") : `Missing artifact ${id}`;
			}).join(" | "),
		])),
	]);
}
