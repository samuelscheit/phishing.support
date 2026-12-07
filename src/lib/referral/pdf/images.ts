import sharp from "sharp";
import type { PDFDocument, PDFImage } from "pdf-lib";

import type { Dossier, DossierSite } from "../dossier";

export type PreparedScreenshot = {
	site: DossierSite;
	siteIndex: number;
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

const MAX_SCREENSHOTS = 6;
const MAX_IMAGE_WIDTH = 900;
const MAX_IMAGE_HEIGHT = 740;
const JPEG_QUALITY = 82;

function isScreenshotFile(file: DossierSite["evidence"][number]): boolean {
	if (file.kind === "website_png") return true;
	const lower = file.name.toLowerCase();
	return (file.kind === "website_evidence" || file.kind === "website_thumbnail") && /\.(png|jpe?g|webp)$/i.test(lower);
}

/** Prefer stamped screenshot (includes address bar & UTC timestamp) or raw `website_png`. */
function screenshotPriority(file: DossierSite["evidence"][number]): number {
	const lower = file.name.toLowerCase();
	if (file.kind === "website_png" && lower === "website.png") return 0;
	if (lower.endsWith("-stamped.png") && !lower.includes("step")) return 1;
	if (file.kind === "website_png") return 2;
	if (lower.endsWith("-stamped.png")) return 3;
	return 4;
}

export function stepLabelFromFilename(name: string): string {
	const stepMatch = name.match(/step(\d+)/i);
	const routeMatch = name.match(/route(\d+)/i);
	const stamped = name.toLowerCase().includes("stamped");
	const parts: string[] = [];
	if (routeMatch) parts.push(`Route ${routeMatch[1]}`);
	if (stepMatch) parts.push(`Schritt ${stepMatch[1]}`);
	else parts.push("Startseite / Hauptansicht");
	if (stamped) parts.push("mit URL-Leiste & Zeitstempel");
	return parts.join(" · ");
}

function siteHasDeInfrastructure(site: DossierSite, dossier: Dossier): boolean {
	return dossier.infrastructure.some(
		(node) => (node.country === "DE" || node.serverCountry === "DE") && node.sites.includes(site.url),
	);
}

function scoreSiteForVisualEvidence(site: DossierSite, dossier: Dossier): number {
	let score = 0;
	if (site.evidence.some(isScreenshotFile)) score += 100;
	if (site.evidence.some((f) => f.kind === "website_png")) score += 30;
	if (site.dataDestinations.length > 0) score += 25;
	if (site.visit && (site.visit.accessSteps.length > 0 || site.visit.actions.length > 0)) score += 20;
	if (siteHasDeInfrastructure(site, dossier)) score += 18;
	if (site.verdict?.quote) score += 10;
	if (site.impersonates.length > 0) score += 5;
	return score;
}

async function normalizeImageForPdf(rawBytes: Uint8Array): Promise<{ bytes: Uint8Array; format: "jpeg" | "png"; width: number; height: number } | undefined> {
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
		// Fall through to raw PNG/JPEG signature check when sharp cannot decode synthetic buffers.
	}
	return undefined;
}

/**
 * Selects up to 6 representative website screenshots across the campaign,
 * loads them via `loadArtifact`, and compresses them cleanly for ERVV PDFs.
 */
export async function loadRepresentativeScreenshots(
	dossier: Dossier,
	loadArtifact?: (artifactId: bigint) => Promise<Uint8Array | undefined>,
	maxCount = MAX_SCREENSHOTS,
): Promise<PreparedScreenshot[]> {
	if (!loadArtifact || !dossier.sites.length) return [];

	const rankedSites = dossier.sites
		.map((site, siteIndex) => ({
			site,
			siteIndex,
			score: scoreSiteForVisualEvidence(site, dossier),
			candidates: site.evidence
				.filter(isScreenshotFile)
				.sort((a, b) => screenshotPriority(a) - screenshotPriority(b) || a.name.localeCompare(b.name)),
		}))
		.filter((entry) => entry.candidates.length > 0)
		.sort((a, b) => b.score - a.score || a.siteIndex - b.siteIndex);

	if (!rankedSites.length) return [];

	const results: PreparedScreenshot[] = [];
	const usedArtifacts = new Set<string>();

	// Pass 1: one primary screenshot per distinct top-ranked site (up to maxCount).
	for (const entry of rankedSites) {
		if (results.length >= maxCount) break;
		for (const candidate of entry.candidates) {
			if (usedArtifacts.has(candidate.artifactId)) continue;
			let raw: Uint8Array | undefined;
			try {
				raw = await loadArtifact(BigInt(candidate.artifactId));
			} catch {
				raw = undefined;
			}
			if (!raw) continue;
			const prepared = await normalizeImageForPdf(raw);
			if (!prepared) continue;
			usedArtifacts.add(candidate.artifactId);
			results.push({
				site: entry.site,
				siteIndex: entry.siteIndex,
				artifactId: candidate.artifactId,
				fileName: candidate.name,
				kind: candidate.kind,
				sha256: candidate.sha256,
				archivedAt: candidate.archivedAt ?? entry.site.firstSeenAt,
				stepLabel: stepLabelFromFilename(candidate.name),
				imageBytes: prepared.bytes,
				format: prepared.format,
				width: prepared.width,
				height: prepared.height,
			});
			break;
		}
	}

	// Pass 2: if fewer than maxCount screenshots found (e.g. small campaign with multi-step flow),
	// include additional distinct step screenshots (avoiding duplicating raw + stamped of the exact same step).
	if (results.length < maxCount) {
		const usedSteps = new Set(results.map((r) => `${r.site.key}:${r.fileName.replace(/-stamped\.(png|jpe?g|webp)$/i, "")}`));
		for (const entry of rankedSites) {
			if (results.length >= maxCount) break;
			for (const candidate of entry.candidates) {
				if (results.length >= maxCount) break;
				if (usedArtifacts.has(candidate.artifactId)) continue;
				const stepKey = `${entry.site.key}:${candidate.name.replace(/-stamped\.(png|jpe?g|webp)$/i, "").replace(/\.(png|jpe?g|webp)$/i, "")}`;
				if (usedSteps.has(stepKey)) continue;
				let raw: Uint8Array | undefined;
				try {
					raw = await loadArtifact(BigInt(candidate.artifactId));
				} catch {
					raw = undefined;
				}
				if (!raw) continue;
				const prepared = await normalizeImageForPdf(raw);
				if (!prepared) continue;
				usedArtifacts.add(candidate.artifactId);
				usedSteps.add(stepKey);
				results.push({
					site: entry.site,
					siteIndex: entry.siteIndex,
					artifactId: candidate.artifactId,
					fileName: candidate.name,
					kind: candidate.kind,
					sha256: candidate.sha256,
					archivedAt: candidate.archivedAt ?? entry.site.firstSeenAt,
					stepLabel: stepLabelFromFilename(candidate.name),
					imageBytes: prepared.bytes,
					format: prepared.format,
					width: prepared.width,
					height: prepared.height,
				});
			}
		}
	}

	return results;
}

export async function embedPreparedScreenshot(doc: PDFDocument, shot: PreparedScreenshot): Promise<PDFImage> {
	return shot.format === "jpeg" ? doc.embedJpg(shot.imageBytes) : doc.embedPng(shot.imageBytes);
}
