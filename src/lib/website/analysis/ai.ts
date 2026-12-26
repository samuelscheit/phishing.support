import { reporterBrowserIdentity } from "../../browser/reporter_identity";
import { isBrowserUnavailable } from "../../browser/fabric";
import { isLlmRateLimited, WAITING_FOR_AI_RATE_LIMIT_INFO } from "../../openai/rate_limit";
import { parseMhtmlSnapshot } from "../archive/mhtml";
import type { WebsiteVerificationGate } from "../archive/types";
import { closeVisitControl, type VisitControl } from "../../site_visit/control";
import { started } from "../../util/async";
import { errorText } from "../../util/error_text";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { retractedSiteGroup } from "../../abuse/retraction/guard";
import { holdOwnership } from "../../abuse/approval/ownership";
import { disputedSignIn, type OwnershipEvidence } from "./ownership_decision";
import { unlessRetractedSite } from "../../abuse/persistence/retraction";
import { ArtifactsEntity } from "../../db/entities/artifacts";
import { getInfo } from "../info/info";
import { runStreamedAnalysisRun } from "../../analysis/run";
import { reportConfirmedWebsiteAbuse } from "../../abuse/submission_reports";
import { joinedCollection, reportOutcome, type JoinedWebsiteReport } from "./filing";
import type { ReporterMetadata } from "../../http/reporter_headers";
import { defaultReasoning, defaultResponseModel } from "../../openai/client";
import { analyzedCaptureStep, routeNames } from "../visit/capture_files";
import { extractPasteCommands } from "../../malware/paste_commands";
import { websiteSite } from "../info/site";
import { accessGateOf, checkBareVisit, type BareVisitDependencies } from "../visit/access_gate";
import { abuseEmailCaseUrl } from "../../abuse/mail/draft";
import { buildWebsiteAnalysisInput } from "./narrative";
import { buildWebsiteReportEvidence, classifiedHiddenFrame, copiedTexts, hiddenCopiedCommands } from "./classification";
import type { WebsiteDevice, WebsiteFunnel, WebsiteHiddenFrame, WebsiteKitResource, WebsiteNavigationHop, WebsiteRoute, WebsiteRouteVisitor, WebsiteVisitRecord } from "../types";
import { emitStep } from "../visit/progress";
import { collectSiblingsOf } from "../visit_queue/collect";
import { capturedArchiveHop, reportableFinding, reportableWebsiteHop, unreportedVerdict, websiteReportUrls } from "../info/report_hops";
import { capturedPageScreenshots, capturedWebsiteData, websiteEvidence } from "./evidence";
import { openLiveView, visitWebsite, type WebsiteChainSite, type WebsiteVisitResult } from "../visit/visit";
import { firstWalkBrowser, ROTATION_EGRESS, sampleRotation, samplesRotation, type RotationBrowser } from "./rotation";
import type { FunnelChain } from "../../abuse/funnel/chain";
import type { DeceptiveFunnelFinding } from "../../abuse/funnel/classification";
import { cloakedDestinationInfo, cloakingSuspectedInfo, harmlessScriptedDestination, targetCountryForGeoTor } from "../archive/cloaking";
import { WebsiteTargetRefusedError } from "../archive/errors";
import { BROWSER_BACKOFF_MS, failWebsiteAnalysis, recordWebsiteAnalysisFailure } from "./failure";
import type { WebsiteAnalysisDependencies, WebsiteCapture } from "./analysis_types";
import type { ReporterInstructions } from "../../submissions/instructions";
import { deceptiveFunnelFinding, funnelOutcomeText, judgeCaseFunnel, reportCaseFunnel } from "./funnel";
import { licenseVerificationFinding, licenseVerificationOutcomeLines, verifyCaseLicenseClaims } from "./license_verification";
import { formatLicenseVerificationProof, reportLicenseImpersonation } from "../../license_verification/report";
import type { LicenseVerificationResult } from "../../license_verification/types";
import { normalizeDomainOrUrlHost } from "../../license_verification/domain";
import type { PaymentOnrampDrop } from "../../payment_onramps/types";
import { extractRoutePaymentOnramps, reportRoutePaymentOnramps } from "./payment_onramps";
import { reportCaseXPosts, xPostOutcomeText, type XPostFinding } from "../../x_ads/reporting";

export type AnalyzeWebsiteOptions = {
	mhtmlSnapshot?: Buffer;
	/** Original captured document URL for retained MHTML, distinct from its submitted URL. */
	archivedUrl?: string;
	/** Original response-by-response provenance for retained MHTML. */
	navigationHops?: WebsiteNavigationHop[];
	/** Set only when MHTML was loaded from this submission's internally archived artifact. */
	trustMhtmlDocumentLocation?: boolean;
	/** Existing evidence screenshot used when a retry parses MHTML locally. */
	screenshotSnapshot?: Buffer;
	/** The verification gate retained MHTML was captured behind. */
	verificationGate?: WebsiteVerificationGate;
	/** Same-host scripts and stylesheets the original live capture of retained MHTML received. */
	kitResources?: WebsiteKitResource[];
	/** Hidden frames the original live capture of retained MHTML recorded. */
	hiddenFrames?: WebsiteHiddenFrame[];
	/** The phone the original live capture of retained MHTML presented. */
	device?: WebsiteDevice;
	/** Reuse the existing website archive artifacts instead of writing duplicates. */
	reuseEvidenceArtifacts?: boolean;
	/**
	 * Reuse `mhtmlSnapshot` directly without launching a live browser; only set
	 * when the stored capture comes from an already-completed walk.
	 */
	reuseStoredCapture?: boolean;
	/** Persisted visit record for `mhtmlSnapshot` so `accessSteps` and actions survive 429 wakeups. */
	storedVisit?: WebsiteVisitRecord;
	/**
	 * Skip `device_cloaked` fallback walks on a resumed stored capture whose
	 * route already completed full device-cloaking assessment before deferral.
	 */
	skipDeviceCloakingFallback?: boolean;
	url: string;
	/** The reporter's instructions for the visit and the analysis. */
	instructions?: ReporterInstructions;
	submissionId: bigint;
} & ReporterMetadata;

export async function analyzeWebsite(options: AnalyzeWebsiteOptions, dependencies: WebsiteAnalysisDependencies = {}): Promise<bigint> {
	const { url, instructions, submissionId, reporterIp, reporterCountry, reporterHeaders, reuseEvidenceArtifacts = false } = options;
	// What the reporter submitted, kept by every write of the case's data.
	const submitted = { url, ...(instructions ? { instructions } : {}) };
	// Automatic retries already spent on this case; the run's own data writes drop the record.
	let priorAttempts = 0;
	// Every step first checks that the visit's job still wants it: a stopped job ends the visit at its next step.
	const step = (name: Parameters<typeof emitStep>[1], progress: number) => {
		dependencies.signal?.throwIfAborted();
		return emitStep(submissionId, name, progress);
	};
	const backoffMs = dependencies.browserBackoffMs ?? BROWSER_BACKOFF_MS;
	// The case's live view, from before its first browser starts until its first walk ended.
	let control: VisitControl | undefined;
	let whois: (() => Promise<Awaited<ReturnType<typeof getInfo>>>) | undefined;
	try {
		const prior = await SubmissionsEntity.get(submissionId);
		// Email-extracted URLs do not inherit the uploader's browser UA (which is incidental to forwarding an email),
		// so they default to Chrome on Windows on the first walk instead of triggering Windows-only cloakers.
		const visitor = prior?.source?.startsWith("email:") ? undefined : reporterBrowserIdentity(reporterHeaders);
		priorAttempts = (prior?.data.kind === "website" && prior.data.website.autoRetry?.attempts) || 0;
		// Claim the submission before any network work: while the row still says
		// `new`, a restart during the first lookup would leave it looking queued
		// forever with no retry path.
		await SubmissionsEntity.update(submissionId, { status: "running", info: "Visiting the site; collecting bounded WHOIS, RDAP, and regional DNS evidence meanwhile." });
		// The lookups run beside the visit; a resumed stored capture reuses WHOIS it already collected.
		const priorWhois = reuseEvidenceArtifacts && prior?.data.kind === "website" ? prior.data.website.whois : undefined;
		const startedWhois = started(priorWhois ? Promise.resolve(priorWhois) : (dependencies.getInfo ?? getInfo)(url));
		whois = startedWhois;
		control = openLiveView(submissionId);
		await step("archive_website", 5);
		// A page the case holds already (the reporter's MHTML, a retry's stored capture) is read without a browser.
		const stored = options.mhtmlSnapshot?.byteLength ? await storedCapture({ ...options, mhtmlSnapshot: options.mhtmlSnapshot }) : undefined;

		let firstRouteData: { archive: WebsiteCapture; analyzedHopIndex: number } | undefined;
		/** Keep the first page of the case's first walk, and say whether the walk goes on: a decoy and a snapshot of another site end the case here. */
		const recordFirstPage = async (archive: WebsiteCapture): Promise<boolean> => {
			if (archive.cloaking?.outcome === "unresolved") {
				// The visit holds only the decoy every reachable route was shown. It
				// is no evidence against any site of the chain.
				await ArtifactsEntity.saveWebsiteArtifacts({ submissionId, archive, evidence: await websiteEvidence(submissionId, url, archive, dependencies, 0) });
				await SubmissionsEntity.update(submissionId, {
					status: "failed",
					info: cloakingSuspectedInfo(archive.cloaking),
					data: { kind: "website", website: { ...submitted, whois: await startedWhois(), archiveUrl: archive.url, routes: [{ hops: archive.navigationHops }], cloaking: archive.cloaking } },
				});
				await step("failed", 100);
				return false;
			}
			await step("save_artifacts", 40);
			// A retry that reuses the stored capture keeps its original evidence package.
			if (!(archive === stored && reuseEvidenceArtifacts)) {
				await ArtifactsEntity.saveWebsiteArtifacts({ submissionId, archive, evidence: await websiteEvidence(submissionId, url, archive, dependencies, 0) });
			}
			const capturedHop = archive.attributionError ? undefined : capturedArchiveHop(archive);
			if (!capturedHop) {
				await SubmissionsEntity.update(submissionId, {
					status: "invalid",
					info: `${archive.attributionError} No report was created; resubmit the exact site whose page should be analyzed.`,
					data: { kind: "website", website: { ...submitted, whois: await startedWhois() } },
				});
				await step("completed", 100);
				return false;
			}
			firstRouteData = { archive, analyzedHopIndex: capturedHop.index };
			await SubmissionsEntity.update(submissionId, {
				status: "running",
				info: null,
				data: {
					kind: "website",
					website: { ...submitted, whois: await startedWhois(), ...capturedWebsiteData(archive), routes: [{ hops: archive.navigationHops, analyzedHopIndex: capturedHop.index }] },
				},
			});
			return true;
		};
		const recordCompletedSinglePageWalk = async (record: NonNullable<WebsiteRoute["visit"]>): Promise<void> => {
			if (!firstRouteData) return;
			await SubmissionsEntity.update(submissionId, {
				data: {
					kind: "website",
					website: {
						...submitted,
						whois: await startedWhois(),
						...capturedWebsiteData(firstRouteData.archive),
						routes: [{ hops: firstRouteData.archive.navigationHops, analyzedHopIndex: firstRouteData.analyzedHopIndex, visit: record }],
					},
				},
			});
		};

		// Every walk of the link, the first one's as route 0: a link that rotates offers per click takes each walk down another.
		const walkRoute = async (route: number, browser: RotationBrowser, walk: Pick<Parameters<typeof visitWebsite>[0], "browser" | "networks" | "egress" | "stored" | "reuseStoredCapture" | "storedVisit" | "onInitialPage" | "onCompletedSinglePageWalk" | "control" | "keepsDevice">): Promise<WalkedRoute | undefined> => {
			const visited = await visitWebsite({ submissionId, route, url, ...(instructions ? { instructions } : {}), dependencies, ...walk });
			if (!visited) return undefined;
			const confirmed = visited.reportable.flatMap((site) => {
				const hop = reportableWebsiteHop(site.archive.navigationHops, visited.assessments, site.archive);
				return hop ? [{ ...site, capturedHop: hop, capture: findingCapture(site) }] : [];
			});
			// The whole chain judged as one affiliate funnel, beside each site's own verdict: a lure that is no
			// phishing page may still mislead visitors through tracking links into a merchant's offer.
			const { chain: funnelChain, funnel } = await judgeCaseFunnel({ submissionId, chain: visited.chain, pages: visited.pages }, dependencies);
			const deceptive = funnel?.verdict.finding === "deceptive_funnel" ? { ...funnel, verdict: funnel.verdict } : undefined;
			// Deterministic regulator/corporate license claim verification over captured pages & network traffic.
			const licenseVerification = await verifyCaseLicenseClaims(
				{ submissionId, targetUrl: visited.archive.url, pages: visited.pages, requests: visited.requests },
				dependencies,
			);
			const paymentOnramps = extractRoutePaymentOnramps({
				chain: visited.chain,
				pages: visited.pages,
				requests: visited.requests,
				sourceOrigin: visited.archive.url,
				...(visited.archive.archivedAt ? { observedAt: visited.archive.archivedAt.toISOString() } : {}),
			});
			const network = visited.archive.route;
			return {
				route,
				visitor: { browser: browser.label, ...(network ? { network } : {}) },
				visited,
				confirmed,
				funnelChain,
				funnel,
				deceptive,
				licenseVerification,
				...(paymentOnramps.length ? { paymentOnramps } : {}),
			};
		};
		const geoTorCountry = targetCountryForGeoTor(url, reporterCountry);
		const firstBrowser = firstWalkBrowser(visitor);
		const reuseStoredCapture = Boolean(stored && options.reuseStoredCapture);
		const firstRoute = await walkRoute(0, firstBrowser, {
			browser: (wanted) => ({ ...wanted, ...(visitor && !wanted.device ? { visitor } : {}), ...(geoTorCountry ? { egressCountry: geoTorCountry } : {}), backoffMs }),
			...(stored ? { stored } : {}),
			...(reuseStoredCapture ? { reuseStoredCapture: true } : {}),
			...(reuseStoredCapture && options.storedVisit ? { storedVisit: options.storedVisit } : {}),
			...(reuseStoredCapture && options.skipDeviceCloakingFallback ? { keepsDevice: true } : {}),
			onInitialPage: recordFirstPage,
			onCompletedSinglePageWalk: recordCompletedSinglePageWalk,
			control,
		});
		// The first page ended the case: a decoy, or a snapshot of another site.
		if (!firstRoute) return submissionId;
		const walked = [firstRoute];
		const visited = firstRoute.visited;
		const { archive } = visited;
		// When the operator's residential exit (e.g. DE) landed on a suspected decoy/cloaker,
		// cross-site redirect, HTTP 4xx/5xx geo-block, or unfinished flow for a link reported
		// from another country (e.g. PL), try a country-pinned Tor exit ({PL}) before giving up:
		// geo-only filters pass where a DE exit is filtered out. (`visited.cloakedDestination`
		// already retried Tor with `egressCountry` inside `visitWebsite`.)
		const firstFound = firstRoute.confirmed.length > 0 || firstRoute.deceptive !== undefined || firstRoute.licenseVerification?.impersonationConfirmed === true;
		const landedOtherSite = (() => {
			try {
				return websiteSite(archive.url) !== websiteSite(url);
			} catch {
				return false;
			}
		})();
		const landedHttpError = visited.capturedHop.status !== null && visited.capturedHop.status >= 400;
		const residentialDecoyed = !firstFound
			&& !visited.cloakedDestination
			&& archive.egress === "residential"
			&& (archive.cloaking?.outcome === "scripted" || visited.inconclusive !== undefined || landedOtherSite || landedHttpError);
		if (residentialDecoyed && geoTorCountry) {
			try {
				const geoRoute = await walkRoute(walked.length, firstBrowser, {
					browser: (wanted) => ({ ...wanted, ...(visitor && !wanted.device ? { visitor } : {}), egress: "phishing", egressCountry: geoTorCountry }),
					networks: ["phishing"],
					egress: "phishing",
					onInitialPage: async (first) => {
						await ArtifactsEntity.saveWebsiteArtifacts({ submissionId, archive: first, evidence: await websiteEvidence(submissionId, url, first, dependencies, walked.length) });
						return true;
					},
				});
				if (geoRoute && (geoRoute.confirmed.length > 0 || geoRoute.deceptive !== undefined || geoRoute.licenseVerification?.impersonationConfirmed === true)) {
					walked.push(geoRoute);
				}
			} catch (error) {
				if (dependencies.signal?.aborted) throw error;
				console.warn(`Country-pinned Tor fallback (${geoTorCountry}) for ${url} failed: ${errorText(error)}`);
			}
		}
		// A link whose first walk passed a tracking link may rotate: it is opened again, from the residential exit, as other browsers.
		const rotation = firstRoute.funnel && samplesRotation(prior?.source) ? await sampleRotation({
			routes: [visited.chain],
			first: firstBrowser,
			visit: async (browser, route, isNew) => {
				await step("sample_rotation", 72);
				const sampled = await walkRoute(route, browser, {
					// Every visit of a sampled walk presents its browser, from the residential exit, in a browser of its own
					// (each Fabric lease is a fresh profile). A failure is not waited out: it ends the sampling.
					browser: (wanted) => {
						const device = wanted.device ?? browser.device;
						return { ...(browser.visitor ? { visitor: browser.visitor } : {}), ...(device ? { device } : {}), egress: ROTATION_EGRESS };
					},
					networks: [ROTATION_EGRESS],
					egress: ROTATION_EGRESS,
					// Each sampled walk is one browser's click; the phone is one of the browsers sampled.
					keepsDevice: true,
					// A visit that only shows a known route ends at its first page; a new one is walked in the same browser.
					onInitialPage: async (first) => {
						if (!isNew(first)) return false;
						await ArtifactsEntity.saveWebsiteArtifacts({ submissionId, archive: first, evidence: await websiteEvidence(submissionId, url, first, dependencies, route) });
						return true;
					},
				});
				if (!sampled) return undefined;
				walked.push(sampled);
				return sampled.visited.chain;
			},
			...(dependencies.rotationBudgetMs !== undefined ? { budgetMs: dependencies.rotationBudgetMs } : {}),
			...(dependencies.signal ? { signal: dependencies.signal } : {}),
		}) : undefined;

		const disputed = separateDisputedSignIns(walked);
		const found = walked.some((route) => route.confirmed.length > 0 || route.deceptive !== undefined || route.licenseVerification?.impersonationConfirmed === true);
		// The case's headline: the first route with a reportable site, else confirmed license impersonation, else a deceptive funnel, else the first walk.
		const headlineRoute = walked.find((route) => route.confirmed.length)
			?? walked.find((route) => route.licenseVerification?.impersonationConfirmed)
			?? walked.find((route) => route.deceptive)
			?? firstRoute!;
		const headline = headlineRoute.confirmed[0] ?? { archive: headlineRoute.visited.archive, capturedHop: headlineRoute.visited.capturedHop, classification: headlineRoute.visited.classification };
		const whoisInfo = await startedWhois();
		// A site that sent other devices elsewhere, or a scripted jump of the residential exit to a chain that shows
		// nothing reportable, cloaks: no verdict rests on what it showed. A destination that turned every network away
		// is said as such, not as a decoy.
		const decoy = found || visited.inconclusive || visited.cloakedDestination ? undefined
			: visited.deviceCloaking ?? (archive.cloaking?.outcome === "scripted" ? harmlessScriptedDestination(archive.cloaking) : undefined);
		const inconclusive = found ? undefined : visited.inconclusive
			&& `Inconclusive: the visit could not finish the site's flow: ${visited.inconclusive} The last page it reached, ${archive.url}, shows nothing reportable by itself; no verdict or report was made.`;
		// Each route found something of its own; with several, each finding names its route.
		const names = routeNames(walked.map((route) => route.visited.chain), websiteSite(url));
		const routeName = (route: WalkedRoute) => (walked.length > 1 ? `Route ${route.route + 1} of ${walked.length}${names[route.route] ? `, via ${names[route.route]}` : ""}: ` : "");
		const routeFinding = (route: WalkedRoute) => [
			...(route.confirmed.length ? [`${route.confirmed.map((site) => buildWebsiteReportEvidence(site.classification, site.capture)).join("\n\n")}\n${route.confirmed.length === 1 ? "The site is reported to the responsible providers." : "Each of these sites is reported to its responsible providers."}`] : []),
			...(route.licenseVerification?.impersonationConfirmed ? [licenseVerificationFinding(route.licenseVerification)] : []),
			...(route.deceptive ? [deceptiveFunnelFinding(route.deceptive.verdict)] : []),
		].join("\n\n");
		const caseFinding = found
			? walked.filter((route) => route.confirmed.length || route.deceptive || route.licenseVerification?.impersonationConfirmed).map((route) => `${routeName(route)}${routeFinding(route)}`).join("\n\n")
			: decoy ? cloakingSuspectedInfo(decoy)
			: visited.cloakedDestination ? cloakedDestinationInfo(visited.cloakedDestination)
			: inconclusive ?? unreportedVerdict(visited.classification, archive.url);

		// The walked routes are stored before the written analysis, which takes minutes: the case page shows the visit's pages meanwhile.
		await SubmissionsEntity.update(submissionId, {
			data: {
				kind: "website",
				website: {
					...submitted,
					whois: whoisInfo,
					...capturedWebsiteData(headline.archive),
					routes: walked.map((route): WebsiteRoute => ({
						hops: route.visited.chain,
						analyzedHopIndex: (route.confirmed[0]?.capturedHop ?? route.visited.capturedHop).index,
						siteAssessments: route.visited.assessments,
						...(route.funnel ? { funnel: route.funnel } : {}),
						...(route.licenseVerification ? { licenseVerification: route.licenseVerification } : {}),
						...(route.paymentOnramps?.length ? { paymentOnramps: route.paymentOnramps } : {}),
						visit: route.visited.record,
						visitor: route.visitor,
					})),
					...(headlineRoute.route ? { analyzedRoute: headlineRoute.route } : {}),
					...(rotation ? { rotation } : {}),
					...(decoy ? { cloaking: decoy } : {}),
					...(!found && visited.cloakedDestination ? { cloakedDestination: visited.cloakedDestination } : {}),
				},
			},
		});

		if (disputed.length && !found) {
			await holdOwnership(submissionId, disputed, true);
			await step("completed", 100);
			return submissionId;
		}

		if (!found && visited.inconclusive && inconclusive) {
			// The visit did not finish (e.g. blocked by a challenge or dead browser session):
			// skip the expensive narrative LLM stream and schedule an automatic retry.
			await failWebsiteAnalysis(submissionId, {
				info: inconclusive,
				data: { unfinishedFlow: visited.inconclusive },
				retry: { attempts: priorAttempts, reason: visited.inconclusive, exhausted: (visits: number) => `The visit stopped there ${visits} times; retry to visit the site again.` },
			});
			await step("failed", 100);
			return submissionId;
		}

		await step("analysis_run", 75);
		await runStreamedAnalysisRun({
			submissionId,
			analysisKind: "analysis",
			options: {
				model: defaultResponseModel,
				input: buildWebsiteAnalysisInput(headline.archive, { finding: caseFinding, analysisInstructions: instructions?.analysis, whois: whoisInfo, pages: headlineRoute.visited.pages, visit: headlineRoute.visited.record, kitResources: headline.archive.kitResources, hopBodies: headline.archive.hopBodies, capturedAt: headline.archive.archivedAt, chain: headlineRoute.visited.chain, ...(headlineRoute.licenseVerification ? { licenseVerification: headlineRoute.licenseVerification } : {}) }),
				reasoning: defaultReasoning,
				tools: [{ type: "web_search" }],
				stream: true,
			},
		}, { client: dependencies.analysisClient });

		const reporter = { reporterIp, reporterCountry, reporterHeaders };
		if (found) {
			await step("reporting", 90);
			const outcomes: string[] = [];
			let filed = false;
			let createdNew = false;
			let firstJoined: JoinedWebsiteReport | undefined;
			for (const route of walked) {
				const reported = await reportRoute(route, { submissionId, reporter, headline: route === headlineRoute, dependencies });
				outcomes.push(...reported.outcomes.map((outcome) => `${routeName(route)}${outcome}`));
				filed ||= reported.filed;
				createdNew ||= reported.createdNew;
				firstJoined ??= reported.firstJoined;
			}
			if (disputed.length) {
				await holdOwnership(submissionId, disputed, !filed);
				if (!filed) {
					await step("completed", 100);
					return submissionId;
				}
			}
			// A case whose every finding was left out (each business of its funnel) is reported nowhere: it says so instead.
			if (!filed) {
				await SubmissionsEntity.update(submissionId, { status: "invalid", info: `${caseFinding}\n${outcomes.join("\n")}\nNo report was created.` });
				await step("completed", 100);
				return submissionId;
			}
			if (!createdNew && firstJoined) {
				const current = await SubmissionsEntity.get(submissionId);
				const collected = joinedCollection(firstJoined);
				await SubmissionsEntity.update(submissionId, {
					status: "collected",
					info: outcomes.join("\n"),
					...(current?.data.kind === "website" ? { data: { kind: "website", website: { ...current.data.website, collected } } } : {}),
				});
			} else {
				await SubmissionsEntity.update(submissionId, { status: "reported", info: outcomes.join("\n") });
				// The other hosts of its domain still waiting for a visit join the report instead.
				await collectSiblingsOf(submissionId);
			}
		} else if (decoy) {
			await SubmissionsEntity.update(submissionId, { status: "failed", info: caseFinding });
			await step("failed", 100);
			return submissionId;
		} else {
			await SubmissionsEntity.update(submissionId, { status: "invalid", info: caseFinding });
		}

		await step("completed", 100);
	} catch (error) {
		// A visit its job stopped (the worker shutting down, the job's deadline)
		// is not the site's failure: the job's recovery decides what happens.
		if (dependencies.signal?.aborted) throw error;
		// No browser could be had (Browser Fabric down, every lease busy): nothing
		// is known of the site. The case waits queued, its retries unspent, and the
		// error reaches the worker, which pauses the visit lane and defers the job.
		if (isBrowserUnavailable(error)) {
			console.warn(`Website analysis ${submissionId.toString()} waits for a browser: ${errorText(error)}`);
			await SubmissionsEntity.update(submissionId, { status: "queued", info: "Waiting for the browser service." });
			throw error;
		}
		if (isLlmRateLimited(error)) {
			console.warn(`Website analysis ${submissionId.toString()} waits for AI capacity: ${errorText(error)}`);
			await SubmissionsEntity.update(submissionId, { status: "queued", info: WAITING_FOR_AI_RATE_LIMIT_INFO });
			throw error;
		}
		if (error instanceof WebsiteTargetRefusedError) {
			await SubmissionsEntity.update(submissionId, { status: "invalid", info: error.message });
			await emitStep(submissionId, "completed", 100);
			return submissionId;
		}
		console.error("Website analysis failed:", error);
		// Keep WHOIS/RDAP evidence even when the visit fails (offline NXDOMAIN hosts especially need registrar info).
		const whoisInfo = await whois?.().catch(() => undefined);
		await recordWebsiteAnalysisFailure(submissionId, error, priorAttempts, whoisInfo ? { whois: whoisInfo } : undefined);
		await emitStep(submissionId, "failed", 100);
	} finally {
		if (control) await closeVisitControl(control);
	}

	return submissionId;
}

/** The case's first page from the snapshot it holds, with what the snapshot's original capture recorded beside it. */
async function storedCapture(options: AnalyzeWebsiteOptions & { mhtmlSnapshot: Buffer }): Promise<WebsiteCapture> {
	const parsed = await parseMhtmlSnapshot({
		url: options.url,
		mhtmlSnapshot: options.mhtmlSnapshot,
		...(options.archivedUrl ? { archivedUrl: options.archivedUrl } : {}),
		...(options.navigationHops ? { navigationHops: options.navigationHops } : {}),
		...(options.trustMhtmlDocumentLocation ? { trustMhtmlDocumentLocation: true } : {}),
		...(options.verificationGate ? { verificationGate: options.verificationGate } : {}),
		...(options.kitResources ? { kitResources: options.kitResources } : {}),
		...(options.hiddenFrames ? { hiddenFrames: options.hiddenFrames } : {}),
		...(options.device ? { device: options.device } : {}),
	});
	return options.screenshotSnapshot ? { ...parsed, screenshotPng: options.screenshotSnapshot } : parsed;
}

/** One walk of the case's link, judged: its sites, the ones found reportable, and the route as a funnel. */
type WalkedRoute = {
	route: number;
	visitor: WebsiteRouteVisitor;
	visited: WebsiteVisitResult;
	confirmed: Array<WebsiteChainSite & { capturedHop: WebsiteNavigationHop; capture: ReturnType<typeof findingCapture> }>;
	funnelChain: FunnelChain;
	funnel?: WebsiteFunnel;
	deceptive?: WebsiteFunnel & { verdict: DeceptiveFunnelFinding };
	licenseVerification?: LicenseVerificationResult;
	paymentOnramps?: PaymentOnrampDrop[];
};

/** Keep an uncertain allegation out of reports, public verdicts and the narrative. */
function separateDisputedSignIns(walked: WalkedRoute[]): OwnershipEvidence[] {
	const held = new Map<string, OwnershipEvidence>();
	const confirmed = new Set<string>();
	for (const route of walked) {
		route.confirmed = route.confirmed.filter((site) => {
			const url = site.capturedHop.url;
			const name = websiteSite(url);
			if (!disputedSignIn(site.classification, url, site.dataDrops)) {
				confirmed.add(name);
				return true;
			}
			if (!held.has(name)) held.set(name, {
				urls: websiteReportUrls(route.visited.chain, site.capturedHop),
				route: route.route,
				step: analyzedCaptureStep(site.archive.navigationHops),
				assessment: site.classification,
				analysisText: buildWebsiteReportEvidence(site.classification, { ...site.capture, accessSteps: route.visited.record.accessSteps }),
				userAgent: site.archive.userAgent,
			});
			route.visited.assessments = route.visited.assessments.map((assessment) => assessment.judgedHopIndex === site.capturedHop.index
				? { hopIndex: assessment.hopIndex, judgedHopIndex: assessment.judgedHopIndex, finding: "insufficient_evidence", ownershipCheck: "unavailable" }
				: assessment);
			return false;
		});
	}
	for (const site of confirmed) held.delete(site);
	return [...held.values()];
}

/**
 * Report what one route found: each reportable site, deduplicated across
 * cases (and across this case's own routes: a site another route already
 * reported is that report), and each business of its deceptive funnel. A
 * site whose group an operator found legitimate (`RetractedSiteError`) is
 * left out. `filed` is false when nothing was reported or joined: every site
 * and every business of its funnel was left out.
 */
async function reportRoute(
	walked: WalkedRoute,
	context: { submissionId: bigint; reporter: ReporterMetadata; headline: boolean; dependencies: WebsiteAnalysisDependencies },
): Promise<{ outcomes: string[]; filed: boolean; createdNew: boolean; firstJoined?: JoinedWebsiteReport }> {
	const { submissionId, reporter, dependencies } = context;
	const { visited, route } = walked;
	const chain = visited.chain;
	// The reporter's browser is what the first walk presented; a sampled route was seen by a browser of ours.
	const reporterBrowser = route === 0 ? reporterBrowserIdentity(reporter.reporterHeaders) : undefined;
	const outcomes: string[] = [];
	let filed = false;
	let createdNew = false;
	let firstJoined: JoinedWebsiteReport | undefined;
	let primarySourceReportId: bigint | undefined;
	const primaryReasons: string[] = [];
	let primaryLegalBrandUrl: string | undefined;
	let xPostSite: { reportId: bigint; finding: XPostFinding; pageUrl: string } | undefined;
	// Each site's own traffic goes with its report, whose investigation reports each of its data drops once;
	// for a site another case already reports, this case's own job reports them against that report.
	for (const [position, site] of walked.confirmed.entries()) {
		const finding = reportableFinding(site.classification);
		const reportUrls = websiteReportUrls(chain, site.capturedHop);
		const accessGate = await reportAccessGate(chain, site.capturedHop.url, site.archive.userAgent, dependencies.bareVisit);
		// Kept with the case for answers to providers: the gate of the page its verdict rests on.
		if (accessGate && context.headline && position === 0) await SubmissionsEntity.setWebsiteField(submissionId, "accessGate", accessGate);
		const baseAnalysisText = buildWebsiteReportEvidence(site.classification, { ...site.capture, ...(reporterBrowser ? { reporterUserAgent: reporterBrowser.override.userAgent } : {}), accessGate, caseUrl: abuseEmailCaseUrl(submissionId), accessSteps: visited.record.accessSteps });
		const licenseProof = walked.licenseVerification?.impersonationConfirmed ? formatLicenseVerificationProof(walked.licenseVerification) : "";
		const analysisText = licenseProof ? `${baseAnalysisText}\n\n${licenseProof}` : baseAnalysisText;
		const created = await unlessRetractedSite(reportConfirmedWebsiteAbuse({
			submissionId,
			urls: reportUrls,
			analysisText,
			...(site.archive.userAgent ? { userAgent: site.archive.userAgent } : {}),
			screenshots: await capturedPageScreenshots(submissionId, { route, step: analyzedCaptureStep(site.archive.navigationHops) }),
			reporter,
			finding,
			// A command the page's copy control hands out unseen fetches its payload like a shown one.
			pasteCommands: [...site.capture.commands, ...hiddenCopiedCommands(site.capture.copied)],
			...(finding.finding === "malware" && site.archive.offeredDownload ? { offeredDownload: site.archive.offeredDownload } : {}),
			...(site.classification.impersonatedBrand ? { legalBrandUrl: site.classification.impersonatedBrand.officialUrl } : {}),
			...(site.classification.hiddenFrame ? { hiddenFrame: classifiedHiddenFrame(site.classification, site.archive.hiddenFrames)! } : {}),
			...(site.backends.length ? { visitCapture: { canaries: visited.canaries, requests: site.requests, backends: site.backends } } : {}),
			...(walked.licenseVerification?.impersonationConfirmed ? { licenseVerification: walked.licenseVerification } : {}),
		}));
		if (!created) {
			const blocked = await retractedSiteGroup(reportUrls[0]!);
			outcomes.push(blocked
				? `Not reported: ${site.capturedHop.url} belongs to ${blocked.siteGroup}, which we found legitimate after an earlier report (case ${blocked.submissionId.toString()}, retracted as a false positive). ${blocked.reason}`.trim()
				: `Not reported: ${site.capturedHop.url} belongs to a site group we found legitimate after an earlier report.`);
			continue;
		}
		filed = true;
		if (created.joined) {
			firstJoined ??= { reportId: created.reportId, submissionId: created.joined.submissionId, pageUrl: site.capturedHop.url };
		} else {
			createdNew = true;
		}
		if (primarySourceReportId === undefined) primarySourceReportId = created.reportId;
		// The X posts that advertise the case's site go with its report; malware outweighs phishing in their notice.
		if (!xPostSite || (finding.finding === "malware" && xPostSite.finding !== "malware")) xPostSite = { reportId: created.reportId, finding: finding.finding, pageUrl: site.capturedHop.url };
		const reasonLabel = finding.finding === "malware" ? "malware distribution" : "phishing";
		if (!primaryReasons.includes(reasonLabel)) primaryReasons.push(reasonLabel);
		if (!primaryLegalBrandUrl && site.classification.impersonatedBrand?.officialUrl) {
			primaryLegalBrandUrl = site.classification.impersonatedBrand.officialUrl;
		}
		outcomes.push(reportOutcome(finding, site.capturedHop.url, reportUrls, created));
	}
	if (walked.licenseVerification?.impersonationConfirmed) {
		const primaryHop = walked.confirmed[0]?.capturedHop ?? visited.capturedHop;
		const primaryArchive = walked.confirmed[0]?.archive ?? visited.archive;
		const primaryUrls = websiteReportUrls(chain, primaryHop);
		const targetDomain = normalizeDomainOrUrlHost(primaryHop.url) ?? new URL(primaryHop.url).hostname;
		const screenshots = await capturedPageScreenshots(submissionId, { route, step: analyzedCaptureStep(primaryArchive.navigationHops) });
		const licenseOutcome = await reportLicenseImpersonation({
			submissionId,
			primaryUrls,
			targetDomain,
			result: walked.licenseVerification,
			analysisText: licenseVerificationFinding(walked.licenseVerification),
			reportPrimary: walked.confirmed.length === 0,
			reporter,
			...(primaryArchive.userAgent ? { userAgent: primaryArchive.userAgent } : {}),
			screenshots,
		});
		outcomes.push(...licenseVerificationOutcomeLines(primaryHop.url, licenseOutcome));
		if (licenseOutcome.primary && primarySourceReportId === undefined) {
			primarySourceReportId = licenseOutcome.primary.reportId;
		}
		if (licenseOutcome.primary || walked.confirmed.length > 0) {
			if (!primaryReasons.includes("verified corporate/regulator license impersonation")) {
				primaryReasons.push("verified corporate/regulator license impersonation");
			}
		}
		if (licenseOutcome.primary && !licenseOutcome.primary.joined) createdNew = true;
		if (licenseOutcome.secondary.some((item) => item.kind === "reported")) createdNew = true;
		filed ||= Boolean(licenseOutcome.primary) || licenseOutcome.secondary.some((item) => item.kind === "reported");
	}
	if (primarySourceReportId !== undefined && walked.paymentOnramps?.length) {
		const primaryHop = walked.confirmed[0]?.capturedHop ?? visited.capturedHop;
		const primaryArchive = walked.confirmed[0]?.archive ?? visited.archive;
		const screenshots = await capturedPageScreenshots(submissionId, { route, step: analyzedCaptureStep(primaryArchive.navigationHops) });
		const firstScreenshot = screenshots[0]?.png?.byteLength
			? { buffer: screenshots[0].png, mimeType: "image/png" as const }
			: undefined;
		const onrampResult = await reportRoutePaymentOnramps(
			{
				submissionId,
				sourceReportId: primarySourceReportId,
				drops: walked.paymentOnramps,
				pageUrl: primaryHop.url,
				reasonSummary: primaryReasons.join(" and ") || "confirmed fraudulent website",
				...(walked.licenseVerification?.impersonationConfirmed ? { licenseVerification: walked.licenseVerification } : {}),
				...(firstScreenshot ? { pageScreenshot: firstScreenshot } : {}),
				...(primaryLegalBrandUrl ? { legalBrandUrl: primaryLegalBrandUrl } : {}),
				reporter,
			},
			dependencies.paymentOnrampReporting,
		);
		outcomes.push(...onrampResult.outcomes);
	}
	if (xPostSite) {
		const xPosts = await reportCaseXPosts({ submissionId, sourceReportId: xPostSite.reportId, finding: xPostSite.finding, pageUrl: xPostSite.pageUrl, reporter }, dependencies.xPostReporting);
		outcomes.push(...xPosts.map(xPostOutcomeText));
	}
	if (walked.deceptive) {
		const funnelOutcomes = await reportCaseFunnel({ submissionId, chain: walked.funnelChain, funnel: walked.deceptive, reporter }, dependencies);
		outcomes.push(...funnelOutcomes.map(funnelOutcomeText));
		const skipped = funnelOutcomes.flatMap((outcome) => outcome.kind === "skipped" ? [{ site: outcome.site, role: outcome.role, reason: outcome.reason }] : []);
		if (skipped.length) await SubmissionsEntity.setWebsiteField(submissionId, `routes[${route}].funnel`, { ...walked.deceptive, skipped });
		if (skipped.length < funnelOutcomes.length) createdNew = true;
		filed ||= skipped.length < funnelOutcomes.length;
	}
	return { outcomes, filed, createdNew, firstJoined };
}

/** What the report about one site's finding is built from: the page's own capture and what it sent off and copied. */
function findingCapture(site: WebsiteChainSite) {
	const { archive } = site;
	const text = archive.text.toString("utf-8");
	return {
		commands: extractPasteCommands(text),
		copied: copiedTexts(archive.clipboardWrites, text),
		navigationHops: archive.navigationHops,
		hiddenFrames: archive.hiddenFrames,
		device: archive.device,
		providerWarning: archive.providerWarning,
		offeredDownload: archive.offeredDownload,
		linkedExtensions: archive.linkedExtensions,
		dataDrops: site.dataDrops,
	};
}

/**
 * The gate in front of a page about to be reported, read from the case's own
 * chain, with what a visitor without its session gets now. A page reached
 * directly is not requested again.
 */
async function reportAccessGate(chain: readonly WebsiteNavigationHop[], capturedUrl: string, userAgent: string | undefined, dependencies?: BareVisitDependencies) {
	const gate = accessGateOf(chain, capturedUrl);
	if (!gate) return undefined;
	const bareVisit = await checkBareVisit(capturedUrl, userAgent, dependencies);
	return bareVisit ? { ...gate, bareVisit } : gate;
}
