import { ArtifactsEntity } from "../../db/entities/artifacts";
import type { ReporterMetadata } from "../../http/reporter_headers";
import { listSiteChecksForTargets } from "../../liveness/repository";
import { TAKEN_DOWN_STATES, type SiteCheckState } from "../../liveness/schema";
import { sha256Hex } from "../../util/hash";
import { hasPathTenants, websiteSite } from "../../website/info/site";
import type { ReportableWebsiteFinding } from "../../website/types";
import { chainHopBodyFileName, latestArtifactNamed } from "../../website/visit/capture_files";
import type { ValidatedAbuseReportRequest } from "../contracts";
import { linkedHostRequest, type LinkedBrand, type PageScreenshot } from "../linked_host_report";
import { unlessRetractedSite } from "../persistence/retraction";
import { AbuseRepository, type CreatedAbuseReport } from "../repository";
import { shortLinkServiceAccount, shortLinkServiceForHost } from "../resolver/service_account";
import { classifyDoorwayHop, type DoorwayClassification, type DoorwayClassificationContext, type DoorwayClassifyDependencies } from "./doorway_classify";
import { isPopularSite, loadPopularDomains, type PopularDomains } from "./popular_domains";
import {
	chainFeedersOf,
	checkRedirector,
	enqueueFeederWatch,
	extractRedirectMechanism,
	watchDedupeKey,
	type ChainFeederRole,
	type RedirectorCheck,
	type RedirectorCheckDependencies,
	type RedirectorOf,
} from "./redirector_watch";

/** What the confirmed destination showed, from its own case. */
export type RedirectorDestination = { url: string; finding: ReportableWebsiteFinding; evidenceQuote?: string };

/** Summary of a payload delivered by the confirmed destination, cited in upstream feeder reports. */
export type RedirectorPayloadSummary = { url: string; sha256?: string; verdict?: string };

/** Verified doorway classification details attached to a doorway report. */
export type DoorwayEvidence = { reason: string; evidenceQuote: string; redirectSnippet?: string };

/** Prior mitigation on the confirmed destination when already known at report time. */
export type DestinationActioned = { state: string; checkedAt: string };

const MAX_CAPTURED_PAGE_CHARACTERS = 64 * 1024;

const FINDING_PHRASE = {
	credential_theft: "credential phishing",
	payment_fraud: "payment fraud",
	none: "phishing",
} as const;

function findingPhrase(finding: ReportableWebsiteFinding): string {
	return finding.finding === "malware" ? "malware distribution" : FINDING_PHRASE[finding.phishingBasis];
}

function checkStatement(check: RedirectorCheck & { checkedAt: string }, destinationUrl: string, role: ChainFeederRole): string {
	if (check.kind === "stays") {
		return role === "doorway"
			? `Checked again at ${check.checkedAt}: the doorway page is still online and requires a browser click/script to follow into the delivery chain.`
			: `Checked again at ${check.checkedAt}: the URL still answers; it sends a browser on by script, which a plain HTTP request does not run.`;
	}
	if (check.kind === "unreachable") return `Checked again at ${check.checkedAt}: the URL did not answer (${check.reason}).`;
	const how = check.page ? "serves a page that immediately sends the visitor on to" : "redirects to";
	const moved = websiteSite(check.url) !== websiteSite(destinationUrl)
		? " That is a new host: the campaign moves its pages to new hosts and keeps handing out this URL."
		: "";
	return `Checked again at ${check.checkedAt}: it ${how} ${check.url}.${moved}`;
}

function chainSummaryLine(redirector: RedirectorOf): string | undefined {
	const distinctHosts: string[] = [];
	let lastSite: string | undefined;
	for (const hop of redirector.recorded.hops) {
		const site = websiteSite(hop.url);
		if (site !== lastSite) {
			distinctHosts.push(hop.url);
			lastSite = site;
		}
	}
	if (distinctHosts.length <= 2) return undefined;
	return `Observed delivery chain: ${distinctHosts.join(" -> ")}.`;
}

function payloadLines(payloads: readonly RedirectorPayloadSummary[] | undefined): string[] {
	if (!payloads?.length) return [];
	return payloads.map((payload) => {
		const details = [
			...(payload.sha256 ? [`SHA-256 ${payload.sha256}`] : []),
			...(payload.verdict ? [`verdict: ${payload.verdict}`] : []),
		];
		return `Confirmed payload delivered by the destination: ${payload.url}${details.length ? ` (${details.join(", ")})` : ""}.`;
	});
}

/**
 * The URL a campaign hands out (in its emails, search results, or ads) that
 * funnels or forwards visitors to its current phishing/malware page. Taking it
 * down stops every link already distributed from reaching both the current
 * destination and replacement hosts it rotates to next.
 */
export function buildRedirectorRequest(params: {
	submissionId: bigint;
	sourceReportId: bigint;
	redirector: RedirectorOf;
	destination: RedirectorDestination;
	check: RedirectorCheck & { checkedAt: string };
	mechanism?: string;
	capturedPageHtml?: string;
	doorway?: DoorwayEvidence;
	payloads?: readonly RedirectorPayloadSummary[];
	destinationActioned?: DestinationActioned;
	pageScreenshot?: PageScreenshot;
} & LinkedBrand): ValidatedAbuseReportRequest {
	const { redirector, destination, check, doorway, payloads, destinationActioned } = params;
	const role: ChainFeederRole = redirector.role ?? (doorway ? "doorway" : "redirector");
	const mechanism = params.mechanism
		?? doorway?.redirectSnippet
		?? extractRedirectMechanism(params.capturedPageHtml ?? check.page?.html ?? "", redirector.redirectTo ?? destination.url);
	const chainLine = chainSummaryLine(redirector);
	const opening = role === "doorway"
		? `This doorway page funnels visitors into a confirmed ${findingPhrase(destination.finding)} chain: on ${redirector.recorded.createdAt.toISOString()} interacting with it led to ${destination.url}, which we confirmed as ${findingPhrase(destination.finding)}.`
		: `This URL forwards visitors to a confirmed ${findingPhrase(destination.finding)} page: on ${redirector.recorded.createdAt.toISOString()} it sent our capture to ${destination.url}, which we confirmed as ${findingPhrase(destination.finding)}.`;
	const description = [
		opening,
		...(doorway ? [`The doorway page presents: ${JSON.stringify(doorway.evidenceQuote)} (${doorway.reason}).`] : []),
		...(chainLine ? [chainLine] : []),
		...(mechanism ? [`Redirect mechanism observed in page source:\n${mechanism}`] : []),
		...(destination.evidenceQuote ? [`That page shows: ${JSON.stringify(destination.evidenceQuote)}.`] : []),
		...payloadLines(payloads),
		...(destinationActioned ? [`The destination ${destination.url} has already been mitigated (${destinationActioned.state} as of ${destinationActioned.checkedAt}), while this ${role} remains live and can route visitors to replacement hosts.`] : []),
		checkStatement(check, destination.url, role),
		"Disabling this URL stops the links already handed out for this campaign from reaching its current page and the ones it moves to next.",
	].join("\n");
	const capturedSnippet = params.capturedPageHtml?.slice(0, MAX_CAPTURED_PAGE_CHARACTERS);
	const shortLinkTarget = shortLinkServiceAccount(redirector.url);
	return linkedHostRequest({
		submissionId: params.submissionId,
		kind: role === "doorway" ? "doorway" : "redirector",
		// One report per feeder: the hosts it moves on to are found and
		// reported as their own cases, never as another report of this URL.
		scope: "host",
		allegationCategory: destination.finding.finding === "malware" ? "malware" : "phishing",
		url: redirector.url,
		...(shortLinkTarget ? { target: { normalizedTarget: shortLinkTarget, targetType: "service_account" } } : {}),
		description,
		originalRequest: {
			kind: "phishing_redirector",
			role,
			submissionId: params.submissionId.toString(),
			sourceReportId: params.sourceReportId.toString(),
			redirectorUrl: redirector.url,
			...(mechanism ? { mechanism } : {}),
			...(doorway ? { doorway } : {}),
			...(payloads?.length ? { payloads } : {}),
			...(destinationActioned ? { destinationActioned } : {}),
			recorded: {
				capturedAt: redirector.recorded.createdAt.toISOString(),
				caseId: redirector.recorded.caseId.toString(),
				chain: redirector.recorded.hops.map(({ url, status, redirectTo, visitorStep }) => ({
					url,
					status,
					...(redirectTo ? { redirectTo } : {}),
					...(visitorStep ? { visitorStep: true } : {}),
				})),
			},
			destination,
			...(capturedSnippet ? { capturedPage: { url: redirector.url, html: capturedSnippet, sha256: sha256Hex(capturedSnippet) } } : {}),
			check: {
				checkedAt: check.checkedAt,
				kind: check.kind,
				urls: check.urls,
				...(check.kind === "destination" ? { destination: check.url } : {}),
				...(check.kind === "unreachable" ? { reason: check.reason } : {}),
				...(check.page ? { page: { ...check.page, sha256: sha256Hex(check.page.html) } } : {}),
			},
		},
		evidenceName: role === "doorway" ? "doorway-evidence.json" : "redirector-evidence.json",
		...(params.pageScreenshot ? { pageScreenshot: params.pageScreenshot } : {}),
		...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
	});
}

export type RedirectorReportDependencies = {
	loadPopularDomains?: () => Promise<PopularDomains>;
	checkRedirector?: (url: string, dependencies: RedirectorCheckDependencies) => Promise<RedirectorCheck>;
	classifyDoorway?: (params: Omit<DoorwayClassificationContext, "registration"> & { submissionId: bigint }, dependencies?: DoorwayClassifyDependencies) => Promise<DoorwayClassification>;
	now?: () => Date;
};

export type RedirectorReportOutcome =
	| { kind: "reported"; role: ChainFeederRole; url: string; report: CreatedAbuseReport }
	| { kind: "skipped"; role: ChainFeederRole; url: string; reason: string };

async function loadCapturedHopHtml(submissionId: bigint, route: number | undefined, hopIndex: number | undefined): Promise<string | undefined> {
	if (route === undefined || hopIndex === undefined) return undefined;
	const artifacts = await ArtifactsEntity.listForSubmission(submissionId);
	const meta = latestArtifactNamed(artifacts, chainHopBodyFileName(route, hopIndex));
	if (!meta) return undefined;
	const artifact = await ArtifactsEntity.get(BigInt(meta.id));
	return artifact ? Buffer.from(artifact.blob).toString("utf8") : undefined;
}

const TAKEDOWN_STATE_TEXT: Partial<Record<SiteCheckState, string>> = {
	cdn_blocked: "blocked behind a CDN warning",
	host_suspended: "suspended by its host",
	domain_suspended: "domain suspended",
	domain_gone: "domain removed",
	backend_down: "data-collection backend down",
	persistently_unreachable: "persistently unreachable",
};

async function destinationActionedStatus(reportId: bigint): Promise<DestinationActioned | undefined> {
	const targets = await AbuseRepository.listTargets(reportId);
	if (!targets.length) return undefined;
	const checks = await listSiteChecksForTargets(targets.map((target) => target.id));
	const latest = checks.at(-1);
	if (!latest || !TAKEN_DOWN_STATES.includes(latest.state)) return undefined;
	return { state: TAKEDOWN_STATE_TEXT[latest.state] ?? latest.state, checkedAt: latest.checkedAt.toISOString() };
}

/**
 * Report every attacker-controlled upstream hop leading to a confirmed page:
 * all contiguous automatic redirectors (stopping at a well-known Tranco site
 * or shared link shortener boundary) and any interactive doorway/lure page
 * confirmed as a dedicated funnel by `classifyDoorway`. Also upgrades watches
 * to run from the top-most automatic redirector and any confirmed doorway.
 */
export async function reportRedirectors(
	params: {
		reportId: bigint;
		submissionId: bigint;
		/** The confirmed page the report is about. */
		pageUrl: string;
		finding: ReportableWebsiteFinding;
		reporter: ReporterMetadata;
		pageScreenshot: () => Promise<PageScreenshot | undefined>;
		payloads?: readonly RedirectorPayloadSummary[];
		signal?: AbortSignal;
	} & LinkedBrand,
	dependencies: RedirectorReportDependencies = {},
): Promise<RedirectorReportOutcome[]> {
	const feeders = await chainFeedersOf(params.submissionId, params.pageUrl);
	if (!feeders.length) return [];

	const nowFn = dependencies.now ?? (() => new Date());
	const outcomes: RedirectorReportOutcome[] = [];
	let popularPromise: Promise<PopularDomains> | undefined;
	const getPopular = () => (popularPromise ??= (dependencies.loadPopularDomains ?? loadPopularDomains)());
	let screenshotPromise: Promise<PageScreenshot | undefined> | undefined;
	const getScreenshot = () => (screenshotPromise ??= params.pageScreenshot());
	let destinationActionedPromise: Promise<DestinationActioned | undefined> | undefined;
	const getDestinationActioned = () => (destinationActionedPromise ??= destinationActionedStatus(params.reportId));

	const reportedAutomatic: RedirectorOf[] = [];

	for (const feeder of feeders) {
		const role: ChainFeederRole = feeder.role ?? "redirector";
		if (feeder.reportedInCase) {
			outcomes.push({ kind: "skipped", role, url: feeder.url, reason: "its site is confirmed in the same chain and reported in its own right" });
			continue;
		}
		const { hostname } = new URL(feeder.url);
		const isPathTenant = hasPathTenants(hostname);
		if (isPathTenant && (!shortLinkServiceForHost(hostname) || !shortLinkServiceAccount(feeder.url))) {
			outcomes.push({ kind: "skipped", role, url: feeder.url, reason: "a shared link service, whose links are reported to the service itself" });
			break;
		}
		if (!isPathTenant && isPopularSite(hostname, await getPopular())) {
			outcomes.push({ kind: "skipped", role, url: feeder.url, reason: "a well-known site (Tranco top list), such as a mail provider's click tracker" });
			break;
		}

		const now = nowFn();
		const checkedAt = now.toISOString();
		const check = await (dependencies.checkRedirector ?? checkRedirector)(feeder.url, { signal: params.signal });
		if (check.kind === "unreachable") {
			outcomes.push({ kind: "skipped", role, url: feeder.url, reason: `it no longer answers (${check.reason})` });
			continue;
		}

		const capturedHtml = await loadCapturedHopHtml(params.submissionId, feeder.route, feeder.hopIndex);
		const htmlForAnalysis = capturedHtml ?? check.page?.html;
		const assessment = feeder.destinationAssessment;

		let doorway: DoorwayEvidence | undefined;
		if (role === "doorway") {
			if (!htmlForAnalysis?.trim()) {
				outcomes.push({ kind: "skipped", role: "doorway", url: feeder.url, reason: "no page HTML was captured to confirm whether this interactive page is a dedicated doorway" });
				break;
			}
			const classification = await (dependencies.classifyDoorway ?? classifyDoorwayHop)({
				submissionId: params.submissionId,
				url: feeder.url,
				...(feeder.redirectTo ? { redirectTo: feeder.redirectTo } : {}),
				...(check.page?.status ? { status: check.page.status } : {}),
				html: htmlForAnalysis,
				hops: feeder.recorded.hops,
				destinationUrl: feeder.destinationUrl,
				destinationFinding: params.finding,
				...(assessment?.evidenceQuote ? { destinationEvidenceQuote: assessment.evidenceQuote } : {}),
			});
			if (classification.finding !== "dedicated_doorway") {
				outcomes.push({ kind: "skipped", role: "doorway", url: feeder.url, reason: classification.reason });
				break;
			}
			doorway = {
				reason: classification.reason,
				evidenceQuote: classification.evidenceQuote,
				...(classification.redirectSnippet ? { redirectSnippet: classification.redirectSnippet } : {}),
			};
		}

		const pageScreenshot = await getScreenshot();
		const destinationActioned = await getDestinationActioned();
		const request = buildRedirectorRequest({
			submissionId: params.submissionId,
			sourceReportId: params.reportId,
			redirector: feeder,
			destination: { url: feeder.destinationUrl, finding: params.finding, ...(assessment?.evidenceQuote ? { evidenceQuote: assessment.evidenceQuote } : {}) },
			check: { ...check, checkedAt },
			...(capturedHtml ? { capturedPageHtml: capturedHtml } : {}),
			...(doorway ? { doorway } : {}),
			...(params.payloads?.length ? { payloads: params.payloads } : {}),
			...(destinationActioned ? { destinationActioned } : {}),
			...(pageScreenshot ? { pageScreenshot } : {}),
			...(params.legalBrandUrl ? { legalBrandUrl: params.legalBrandUrl } : {}),
		});
		const report = await unlessRetractedSite(AbuseRepository.createReport({ request, reporter: params.reporter, submissionId: params.submissionId }));
		if (!report) {
			outcomes.push({ kind: "skipped", role, url: feeder.url, reason: "its site group was marked legitimate by an operator" });
			continue;
		}
		outcomes.push({ kind: "reported", role, url: feeder.url, report });
		if (role === "redirector") {
			reportedAutomatic.push(feeder);
		} else {
			await enqueueFeederWatch({
				reportId: params.reportId,
				url: feeder.url,
				destinationUrl: feeder.destinationUrl,
				doorway: true,
				...(htmlForAnalysis ? { pageSha256: sha256Hex(htmlForAnalysis) } : {}),
				now,
			});
		}
		if (isPathTenant) break;
	}

	// Upgrade automatic redirector watch to the top-most reported automatic hop
	// (e.g., getmacapps.org above macstorehub.download) and drop redundant
	// lower-hop automatic watches (including lower hops that were already dead).
	const topAutomatic = reportedAutomatic.at(-1);
	if (topAutomatic) {
		const topIndex = feeders.indexOf(topAutomatic);
		await enqueueFeederWatch({
			reportId: params.reportId,
			url: topAutomatic.url,
			destinationUrl: topAutomatic.destinationUrl,
			now: nowFn(),
		});
		for (const lower of feeders.slice(0, topIndex)) {
			if ((lower.role ?? "redirector") === "redirector") {
				await AbuseRepository.discardQueuedJob(watchDedupeKey(lower.url));
			}
		}
	}

	return outcomes;
}
