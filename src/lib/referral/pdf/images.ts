import { representativeEvidence } from "../observations";
import sharp from "sharp";
import type { PDFDocument, PDFImage } from "pdf-lib";

import { thirdPartyServiceOf } from "../../network/third_party_services";
import type { Dossier, DossierSite } from "../dossier";

export type PreparedScreenshot = {
	site: DossierSite;
	siteIndex: number;
	stepNumber: number;
	routeNumber: number;
	artifactId: string;
	fileName: string;
	kind: string;
	sha256: string;
	archivedAt?: string;
	stepLabel: string;
	imageBytes: Uint8Array;
	format: "jpeg" | "png";
	width: number;
	height: number;
};

export type SiteStepArtifactMeta = {
	stepNumber: number;
	routeNumber: number;
	artifactId: string;
	fileName: string;
	kind: string;
	sha256: string;
	archivedAt?: string;
	stepLabel: string;
};

const MAX_STEP_SCREENSHOTS = 6;
const MAX_IMAGE_WIDTH = 900;
const MAX_IMAGE_HEIGHT = 740;
const JPEG_QUALITY = 82;

export function isScreenshotFile(file: DossierSite["evidence"][number]): boolean {
	if (file.kind === "website_png") return true;
	const lower = file.name.toLowerCase();
	return (file.kind === "website_evidence" || file.kind === "website_thumbnail") && /\.(png|jpe?g|webp)$/i.test(lower);
}

/** Prefer stamped screenshot (includes address bar & UTC timestamp) or raw `website_png`. */
function screenshotVariantPriority(file: DossierSite["evidence"][number]): number {
	const lower = file.name.toLowerCase();
	if (lower.endsWith("-stamped.png")) return 0;
	if (file.kind === "website_png") return 1;
	if (lower.endsWith(".png")) return 2;
	return 3;
}

export function parseStepCoordinates(fileName: string): { routeNumber: number; stepNumber: number; stem: string } {
	const routeMatch = fileName.match(/route(\d+)/i);
	const stepMatch = fileName.match(/step(\d+)/i);
	const routeNumber = routeMatch ? Number.parseInt(routeMatch[1]!, 10) : 1;
	const stepNumber = stepMatch ? Number.parseInt(stepMatch[1]!, 10) : 1;
	const stem = fileName
		.toLowerCase()
		.replace(/-stamped\.(png|jpe?g|webp)$/i, "")
		.replace(/-thumb\.(png|jpe?g|webp)$/i, "")
		.replace(/\.(png|jpe?g|webp)$/i, "");
	return { routeNumber, stepNumber, stem };
}

export function stepLabelFromFilename(name: string): string {
	const { routeNumber, stepNumber } = parseStepCoordinates(name);
	const base = stepNumber <= 1 ? "Startseite (Erstaufruf)" : `Folgeseite (Schritt ${stepNumber})`;
	return routeNumber > 1 ? `Route ${routeNumber} · ${base}` : base;
}

/**
 * Deduplicates screenshot artifacts of a single site by logical step
 * (keeping the best variant per step, preferring stamped PNG with URL bar & UTC time),
 * ordered chronologically by route and step number.
 */
export function listDistinctSiteStepScreenshots(site: DossierSite): SiteStepArtifactMeta[] {
	const byStep = new Map<string, { meta: SiteStepArtifactMeta; priority: number }>();
	for (const file of representativeEvidence(site)) {
		if (!isScreenshotFile(file)) continue;
		const { routeNumber, stepNumber, stem } = parseStepCoordinates(file.name);
		const key = `${routeNumber}:${stepNumber}:${stem}`;
		const priority = screenshotVariantPriority(file);
		const prev = byStep.get(key);
		if (prev && prev.priority <= priority) continue;
		byStep.set(key, {
			priority,
			meta: {
				routeNumber,
				stepNumber,
				artifactId: file.artifactId,
				fileName: file.name,
				kind: file.kind,
				sha256: file.sha256,
				archivedAt: file.archivedAt ?? site.firstSeenAt,
				stepLabel: stepLabelFromFilename(file.name),
			},
		});
	}
	return [...byStep.values()]
		.map((v) => v.meta)
		.sort((a, b) => a.routeNumber - b.routeNumber || a.stepNumber - b.stepNumber || a.fileName.localeCompare(b.fileName));
}

function siteHasDeInfrastructure(site: DossierSite, dossier: Dossier): boolean {
	return dossier.infrastructure.some(
		(node) => (node.country === "DE" || node.serverCountry === "DE") && node.sites.includes(site.url),
	);
}

function scoreSiteAsRepresentative(site: DossierSite, dossier: Dossier): number {
	let score = 0;
	const distinctShots = listDistinctSiteStepScreenshots(site);
	if (distinctShots.length > 0) score += 120;
	if (distinctShots.length > 1) score += Math.min(45, (distinctShots.length - 1) * 15);
	if (site.evidence.some((f) => f.kind === "website_png")) score += 30;
	if (site.pages.length > 0) score += 15;
	if (site.verdict?.quote) score += 25;
	if (site.verdict?.fields.length) score += 10;
	const realDrops = site.dataDestinations.filter((d) => {
		try {
			return !d.brandOwned && !thirdPartyServiceOf(new URL(d.url).hostname);
		} catch {
			return !d.brandOwned;
		}
	});
	if (realDrops.length > 0) score += 30;
	if (site.visit?.accessSteps.some((s) => Boolean(s.synthetic || s.action === "type"))) score += 25;
	if (siteHasDeInfrastructure(site, dossier)) score += 20;
	if (site.impersonates.length > 0) score += 5;
	return score;
}

async function normalizeImageForPdf(
	rawBytes: Uint8Array,
): Promise<{ bytes: Uint8Array; format: "jpeg" | "png"; width: number; height: number } | undefined> {
	if (!rawBytes.byteLength) return undefined;
	try {
		const pipeline = sharp(rawBytes, { failOn: "none" })
			.rotate()
			.resize({
				width: MAX_IMAGE_WIDTH,
				height: MAX_IMAGE_HEIGHT,
				fit: "inside",
				withoutEnlargement: true,
			})
			.flatten({ background: { r: 255, g: 255, b: 255 } });

		const { data, info } = await pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: true }).toBuffer({ resolveWithObject: true });
		if (info.width > 0 && info.height > 0 && data.byteLength > 0) {
			return { bytes: new Uint8Array(data), format: "jpeg", width: info.width, height: info.height };
		}
	} catch {
		// Gracefully skip corrupt/non-image buffers.
	}
	return undefined;
}

async function loadScreenshotsForSite(
	site: DossierSite,
	siteIndex: number,
	loadArtifact: (artifactId: bigint) => Promise<Uint8Array | undefined>,
	maxSteps = MAX_STEP_SCREENSHOTS,
): Promise<PreparedScreenshot[]> {
	// Group all candidate variants per logical step so if stamped fails to decode we fall back to raw website_png.
	const variantsByStep = new Map<string, { routeNumber: number; stepNumber: number; files: DossierSite["evidence"] }>();
	for (const file of representativeEvidence(site)) {
		if (!isScreenshotFile(file)) continue;
		const { routeNumber, stepNumber, stem } = parseStepCoordinates(file.name);
		const key = `${routeNumber}:${stepNumber}:${stem}`;
		const entry = variantsByStep.get(key) ?? { routeNumber, stepNumber, files: [] };
		entry.files.push(file);
		variantsByStep.set(key, entry);
	}

	const orderedSteps = [...variantsByStep.values()].sort(
		(a, b) => a.routeNumber - b.routeNumber || a.stepNumber - b.stepNumber,
	);

	const results: PreparedScreenshot[] = [];
	for (const step of orderedSteps) {
		if (results.length >= maxSteps) break;
		const sortedVariants = [...step.files].sort(
			(a, b) => screenshotVariantPriority(a) - screenshotVariantPriority(b) || a.name.localeCompare(b.name),
		);
		for (const candidate of sortedVariants) {
			let raw: Uint8Array | undefined;
			try {
				raw = await loadArtifact(BigInt(candidate.artifactId));
			} catch {
				raw = undefined;
			}
			if (!raw) continue;
			const prepared = await normalizeImageForPdf(raw);
			if (!prepared) continue;
			results.push({
				site,
				siteIndex,
				stepNumber: step.stepNumber,
				routeNumber: step.routeNumber,
				artifactId: candidate.artifactId,
				fileName: candidate.name,
				kind: candidate.kind,
				sha256: candidate.sha256,
				archivedAt: candidate.archivedAt ?? site.firstSeenAt,
				stepLabel: stepLabelFromFilename(candidate.name),
				imageBytes: prepared.bytes,
				format: prepared.format,
				width: prepared.width,
				height: prepared.height,
			});
			break;
		}
	}
	return results;
}

/**
 * Selects the ONE best-documented representative site of the campaign and loads its
 * chronological step-by-step screenshots (strongly preferring a site with actual loadable
 * screenshots, captured pages, verdict/quote, and DE infrastructure).
 */
export async function loadRepresentativeSiteWalkthroughImages(
	dossier: Dossier,
	loadArtifact?: (artifactId: bigint) => Promise<Uint8Array | undefined>,
	maxSteps = MAX_STEP_SCREENSHOTS,
): Promise<{ site: DossierSite; siteIndex: number; screenshots: PreparedScreenshot[] } | undefined> {
	if (!dossier.sites.length) return undefined;

	const ranked = dossier.sites
		.map((site, siteIndex) => ({
			site,
			siteIndex,
			score: scoreSiteAsRepresentative(site, dossier),
		}))
		.sort((a, b) => b.score - a.score || a.siteIndex - b.siteIndex);

	if (loadArtifact) {
		for (const entry of ranked) {
			if (!listDistinctSiteStepScreenshots(entry.site).length) continue;
			const shots = await loadScreenshotsForSite(entry.site, entry.siteIndex, loadArtifact, maxSteps);
			if (shots.length > 0) {
				return { site: entry.site, siteIndex: entry.siteIndex, screenshots: shots };
			}
		}
	}

	const top = ranked[0]!;
	return { site: top.site, siteIndex: top.siteIndex, screenshots: [] };
}

export async function embedPreparedScreenshot(doc: PDFDocument, shot: PreparedScreenshot): Promise<PDFImage> {
	return shot.format === "jpeg" ? doc.embedJpg(shot.imageBytes) : doc.embedPng(shot.imageBytes);
}
