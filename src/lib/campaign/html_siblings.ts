import { parse as parseHtml } from "node-html-parser";

import { isPopularSite, loadPopularDomains, type PopularDomains } from "../abuse/origin/popular_domains";
import { normalizePublicHttpUrl } from "../abuse/security/security";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { isSameOwnedSite } from "../network/registered_domain";
import { isOwnServiceHost } from "../network/service_identity";
import { createWebsiteSubmission, websiteSubmissionDedupeKey } from "../submissions/website";

export const HTML_SIBLING_SOURCE = "html-sibling";
const MAX_SIBLINGS_PER_PAGE = 5;

const OS_GATE_SIGNAL = /\bnavigator\.(?:userAgent|platform|userAgentData)\b/i;
const REDIRECT_SIGNAL = /\b(?:location|redirect|new\s+URL)\b/i;

const REDIRECT_VAR_URL = /(?:const|let|var)\s+[a-zA-Z_$][\w$]*(?:Site|Redirect|Target|Fallback|Windows|Win|Mac|Macos|Linux|Android|Ios|Desktop|Mobile)Url\s*=\s*['"](https?:\/\/[^'"\s]+)['"]/gi;
const LOCATION_NAV_URL = /(?:window\.)?location(?:\.href\s*=|\.(?:replace|assign)\s*\()\s*['"](https?:\/\/[^'"\s]+)['"]/gi;

/**
 * Extract cross-origin sibling URLs hardcoded inside inline OS/UA-gated
 * redirect scripts (e.g. `const windowsSiteUrl = 'https://alcovewin.com/';`
 * in a macOS ClickFix landing page).
 */
export function extractInlineRedirectSiblings(html: string, pageUrl: string): string[] {
	let pageHost: string;
	try {
		pageHost = new URL(pageUrl).hostname.toLowerCase();
	} catch {
		return [];
	}

	let root: ReturnType<typeof parseHtml>;
	try {
		root = parseHtml(html);
	} catch {
		return [];
	}

	const found = new Set<string>();
	for (const scriptEl of root.querySelectorAll("script")) {
		if (scriptEl.getAttribute("src")) continue;
		const body = scriptEl.text;
		if (!body || !OS_GATE_SIGNAL.test(body) || !REDIRECT_SIGNAL.test(body)) continue;

		for (const pattern of [REDIRECT_VAR_URL, LOCATION_NAV_URL]) {
			pattern.lastIndex = 0;
			for (const match of body.matchAll(pattern)) {
				const rawUrl = match[1];
				if (!rawUrl) continue;
				const publicUrl = normalizePublicHttpUrl(rawUrl);
				if (!publicUrl) continue;
				const host = new URL(publicUrl).hostname.toLowerCase();
				if (isSameOwnedSite(host, pageHost) || isOwnServiceHost(host)) continue;
				found.add(publicUrl);
				if (found.size >= MAX_SIBLINGS_PER_PAGE) return [...found].sort();
			}
		}
	}

	return [...found].sort();
}

export type HtmlSiblingDependencies = {
	loadHopHtmlBodies?: (submissionId: bigint) => Promise<string[]>;
	loadPopularDomains?: () => Promise<PopularDomains>;
	findSubmissionIdByDedupeKey?: (dedupeKey: string) => Promise<bigint | undefined>;
	submit?: typeof createWebsiteSubmission;
};

async function loadStoredHopHtmlBodies(submissionId: bigint): Promise<string[]> {
	const metas = (await ArtifactsEntity.listForSubmission(submissionId)).filter((meta) => meta.kind === "website_hop_body");
	const bodies: string[] = [];
	for (const meta of metas) {
		const artifact = await ArtifactsEntity.get(BigInt(meta.id));
		if (artifact?.blob) bodies.push(Buffer.from(artifact.blob).toString("utf8"));
	}
	return bodies;
}

/**
 * Inspect stored hop HTML bodies of a confirmed campaign site for hardcoded
 * cross-origin OS-gate redirect siblings and enqueue any new non-popular
 * targets for full visit and classification.
 */
export async function enqueueHtmlRedirectSiblings(
	params: { submissionId: bigint; pageUrl: string },
	dependencies: HtmlSiblingDependencies = {},
): Promise<string[]> {
	const bodies = await (dependencies.loadHopHtmlBodies ?? loadStoredHopHtmlBodies)(params.submissionId);
	if (!bodies.length) return [];

	const candidates = new Set<string>();
	for (const html of bodies) {
		for (const url of extractInlineRedirectSiblings(html, params.pageUrl)) {
			candidates.add(url);
		}
	}
	if (!candidates.size) return [];

	const popular = await (dependencies.loadPopularDomains ?? loadPopularDomains)();
	const findSubmission = dependencies.findSubmissionIdByDedupeKey ?? ((key: string) => SubmissionsEntity.findIdByDedupeKey(key));
	const submit = dependencies.submit ?? createWebsiteSubmission;
	const source = `${HTML_SIBLING_SOURCE}:${params.submissionId.toString()}`;

	const submitted: string[] = [];
	for (const url of candidates) {
		const host = new URL(url).hostname.toLowerCase();
		if (isPopularSite(host, popular)) continue;
		if ((await findSubmission(websiteSubmissionDedupeKey(url))) !== undefined) continue;
		try {
			await submit({ url, source, fairKey: `source:${HTML_SIBLING_SOURCE}` });
			submitted.push(url);
		} catch {
			// Best-effort sibling discovery never fails campaign linking.
		}
	}
	return submitted;
}
