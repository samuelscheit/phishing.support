import { AbuseRepository } from "../abuse/repository";
import type { AbuseMailClassification, AbuseReport } from "../abuse/schema";
import { routeEventFacts, routeOutcomeOf, wasDelivered, type RouteVerdict } from "../provider_stats/route_outcome";
import { comparePages, groupMembersBySite, memberKey, screenshotPage, siteOf, sitePages, type CampaignSite } from "../campaign/members";
import { reportedSiteRoute, websiteRoutes } from "../website/routes";
import type { CapturePage } from "../website/visit/capture_files";
import { CampaignRepository, type CampaignMemberView } from "../campaign/repository";
import { campaignIndicatorKinds, type CampaignIndicator } from "../campaign/schema";
import { indicatorKey, siteObservations, type DossierEvidenceFile, type DossierObservation } from "./observations";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import type { Submission } from "../db/schema";
import type { WebsiteAccessStep } from "../website/types";
import { describeDataEntryField, type WebsiteRoute } from "../website/types";
import { isAuthorityRoute, isPreservationRoute } from "./routes";
import { indicatorInfrastructure, isNonRecordHolderProvider, locateInfrastructure, mergeInfrastructure, routeInfrastructure, type InfrastructureClaim, type InfrastructureNode, type NetworkLookup } from "./infrastructure";
import { thirdPartyServiceOf } from "../network/third_party_services";
import { hostOf } from "../network/url";
import { record, text } from "../util/values";

/** One provider a site was reported to, and what became of the report. */
type DossierProviderReport = {
	routeId?: string;
	provider: string;
	target: string;
	channel: "email" | "form" | "none";
	contact?: string;
	status: string;
	/** First delivery established by the route's actual history. */
	reportedAt?: string;
	confirmationId?: string;
};

/** One mail to or from a provider about the site; the archive carries it as the original .eml. */
export type DossierMail = {
	reportId: string;
	routeId?: string;
	status?: string;
	classification?: AbuseMailClassification;
	direction: "inbound" | "outbound";
	occurredAt: string;
	provider: string;
	from?: string;
	to: string[];
	subject?: string;
	/** The stored original message, when there is one. */
	raw?: { artifactId: string; sha256: string; size: number };
	/** The message text, only when no original is stored. */
	text?: string;
};

/** Where the page sent the synthetic values our visit entered. */
type DossierDataDestination = {
	url: string;
	method: string;
	fields: string[];
	sameSite: boolean;
	/** Set when the host is the imitated brand's own (its real API a kit relays to), never the operator's: why. */
	brandOwned?: string;
};

/** Why the site was judged phishing or malware: the classifier's finding on the reported page. */
type DossierVerdict = {
	finding: string;
	basis?: string;
	/** The page's own words that show it, verbatim and in its language. */
	quote?: string;
	impersonates?: { name: string; officialUrl: string };
	/** The page's fields that collect the data, as the page labels them. */
	fields: string[];
	pageUrl?: string;
};

/** The visit through the site as the case recorded it at the time. */
/** The walk of a site: how it ended, what was done (by our agent, or a person who took over its browser) and the steps that reach the content. */
type DossierVisit = {
	outcome: string;
	failure?: string;
	actions: Array<{ kind: string; text: string; actor?: WebsiteAccessStep["actor"] }>;
	accessSteps: WebsiteAccessStep[];
	pages?: Array<{ url: string; title?: string; at: string }>;
};

/** One distinct site of the campaign, collapsing repeated or joined case observations of the same site. */
export type DossierSite = {
	/** Canonical member key of the site's primary observation (`${submissionId}:${reportId}`). */
	key: string;
	/** Every member key collapsed into this site (primary first), for matching historical campaign mails. */
	memberKeys: string[];
	/** Every case, its own indicator evidence, and references into this site’s files. */
	observations: DossierObservation[];
	submissionId: string;
	/** The site's primary report, the case's own or the one it joined. */
	reportId: string;
	/** The case's judged page of the site. */
	url: string;
	/** The captured judged page (`websiteCaptureFileNames`), when the case captured one. */
	page?: CapturePage;
	/** Every captured page of the site the case was shown, route by route in chain order. */
	pages: CapturePage[];
	host: string;
	firstSeenAt: string;
	registeredAt?: string;
	registrar?: string;
	/** The site's DNS answers when it was analyzed. */
	dns: { a: string[]; aaaa: string[]; cname: string[]; ns: string[] };
	dataDestinations: DossierDataDestination[];
	verdict?: DossierVerdict;
	visit?: DossierVisit;
	/** What we told the providers about the site. */
	reportText?: string;
	impersonates: string[];
	/** The site report's providers and those of the reports its investigation added (data drops, payload hosts). */
	reports: DossierProviderReport[];
	/** Every mail exchanged with providers about the site, oldest first; never the authorities'. */
	correspondence: DossierMail[];
	evidence: DossierEvidenceFile[];
	indicators: Array<Pick<CampaignIndicator, "kind" | "value" | "links" | "evidence">>;
};

/** One indicator with every site of the campaign that showed it. */
export type DossierIndicator = {
	kind: CampaignIndicator["kind"];
	value: string;
	links: boolean;
	evidence: Record<string, unknown>;
	sites: string[];
};

export type Dossier = {
	campaignId: string;
	generatedAt: string;
	firstSeenAt: string;
	lastSeenAt: string;
	sites: DossierSite[];
	indicators: DossierIndicator[];
	/** Every provider holding records about the operator, with its role and states. */
	infrastructure: InfrastructureNode[];
	impersonates: string[];
	/** What the sites asked visitors to enter, as the visits' synthetic values showed, in German. */
	dataRequested: string[];
	/** The same as field names (`email`, `password`, …). */
	requestedFields: string[];
};

/** A lookup by one id: what a repository lookup that also takes many does for one. */
type ById<Lookup extends (ids: bigint | readonly bigint[]) => unknown> = (id: bigint) => ReturnType<Lookup>;

export type DossierDependencies = {
	listMembers?: (campaignId: bigint) => Promise<CampaignMemberView[]>;
	loadSubmission?: (submissionId: bigint) => Promise<Submission | undefined>;
	listReports?: ById<typeof AbuseRepository.listReportsForSubmission>;
	listRoutes?: ById<typeof AbuseRepository.listRoutes>;
	listTargets?: ById<typeof AbuseRepository.listTargets>;
	listRuns?: ById<typeof AbuseRepository.listProviderRunsForReport>;
	listArtifacts?: ById<typeof ArtifactsEntity.listForSubmission>;
	listMail?: ById<typeof AbuseRepository.listMailForReport>;
	listEvents?: ById<typeof AbuseRepository.listNonJobEvents>;
	listReportArtifacts?: ById<typeof AbuseRepository.listArtifactMetadata>;
	/** Network lookups for buildReferralDossier; RIPEstat and DNS by default. */
	lookupNetwork?: NetworkLookup;
	now?: () => Date;
};

const FIELD_LABELS: Readonly<Record<string, string>> = {
	email: "E-Mail-Adresse",
	password: "Passwort",
	phone: "Telefonnummer",
	cardNumber: "Kartennummer",
	oneTimeCode: "Einmalcode (TAN/OTP)",
};


const DELIVERED_ROUTE_STATUSES: ReadonlySet<string> = new Set(["submitted", "awaiting_provider_reply", "acknowledged"]);

function dossierReportStatus(rawStatus: string, verdict: RouteVerdict, channel: DossierProviderReport["channel"]): string {
	if (verdict === "bounced") return "delivery_failed";
	if (verdict === "action_taken" || verdict === "acknowledged") return verdict;
	if (verdict === "rejected" || verdict === "not_monitored") return "provider_rejected";
	if (verdict === "needs_more_information") {
		return DELIVERED_ROUTE_STATUSES.has(rawStatus) ? rawStatus : "acknowledged";
	}
	if (verdict === "no_reply" || verdict === "no_decision") {
		return DELIVERED_ROUTE_STATUSES.has(rawStatus) ? rawStatus : channel === "email" ? "awaiting_provider_reply" : "submitted";
	}
	if (!wasDelivered(verdict) && DELIVERED_ROUTE_STATUSES.has(rawStatus)) return "delivery_failed";
	return rawStatus;
}

function registrarName(submission: Submission | undefined): string | undefined {
	if (submission?.data.kind !== "website") return undefined;
	const registrar = submission.data.website.whois?.rdap?.registrar;
	const vcard = registrar?.vcard;
	const name = vcard?.fn ?? vcard?.org;
	return typeof name === "string" && name.trim() ? name.trim() : registrar?.handle;
}

function siteDns(submission: Submission | undefined): DossierSite["dns"] {
	const dns = submission?.data.kind === "website" ? submission.data.website.whois?.dns : undefined;
	return { a: dns?.A ?? [], aaaa: dns?.AAAA ?? [], cname: dns?.CNAME ?? [], ns: dns?.NS ?? [] };
}

/**
 * The route of the case that showed the member's site: the first route that
 * found it reportable, else the case's analyzed route. Its walk is the one
 * that sent the member's site the synthetic values.
 */
function memberRoute(submission: Submission | undefined, member: CampaignMemberView): WebsiteRoute | undefined {
	if (submission?.data.kind !== "website") return undefined;
	const website = submission.data.website;
	const reported = reportedSiteRoute(website, member.site);
	return websiteRoutes(website)[reported?.route ?? website.analyzedRoute ?? 0];
}

function dataDestinations(route: WebsiteRoute | undefined): DossierDataDestination[] {
	const unique = new Map<string, DossierDataDestination>();
	for (const request of route?.visit?.dataSent ?? []) {
		const key = `${request.method} ${request.url}`;
		const entry = unique.get(key) ?? { url: request.url, method: request.method, fields: [], sameSite: request.sameSite, ...(request.brandOwned ? { brandOwned: `${request.brandOwned.brand}'s own server: ${request.brandOwned.evidence}` } : {}) };
		entry.fields = [...new Set([...entry.fields, ...request.fields])];
		unique.set(key, entry);
	}
	return [...unique.values()];
}

/** The case's reportable assessment of the member's site: the page its report is about. A case without a recorded chain judged one site. */
function verdictOf(route: WebsiteRoute | undefined, member: CampaignMemberView): DossierVerdict | undefined {
	const hops = route?.hops ?? [];
	const assessment = route?.siteAssessments?.find((candidate) => (candidate.finding === "phishing" || candidate.finding === "malware")
		&& (!hops.length || siteOf(hops.find((hop) => hop.index === candidate.hopIndex)?.url) === member.site));
	if (!assessment) return undefined;
	const pageUrl = member.url;
	return {
		finding: assessment.finding,
		...(assessment.phishingBasis ? { basis: assessment.phishingBasis } : {}),
		...(assessment.evidenceQuote ? { quote: assessment.evidenceQuote } : {}),
		...(assessment.impersonatedBrand ? { impersonates: assessment.impersonatedBrand } : {}),
		fields: (assessment.collectionFields ?? []).map(describeDataEntryField),
		pageUrl,
	};
}

function visitOf(route: WebsiteRoute | undefined): DossierVisit | undefined {
	const visit = route?.visit;
	if (!visit) return undefined;
	return {
		outcome: visit.outcome,
		...(visit.failure ? { failure: visit.failure } : {}),
		actions: visit.actions.map(({ kind, text, actor }) => ({ kind, text, ...(actor ? { actor } : {}) })),
		// Visits recorded before the steps were kept have none.
		accessSteps: visit.accessSteps ?? [],
		...(visit.pages?.length ? { pages: visit.pages } : {}),
	};
}

function registeredAt(submission: Submission | undefined): string | undefined {
	if (submission?.data.kind !== "website") return undefined;
	return submission.data.website.whois?.rdap?.events?.registration;
}

/** The site report a derived report came from, as its stored request names it. */
async function derivedFrom(report: AbuseReport): Promise<string | undefined> {
	const [request] = await AbuseRepository.listArtifacts(report.id, ["original_request"]);
	if (!request) return undefined;
	try {
		const source = (JSON.parse(Buffer.from(request.blob).toString("utf8")) as { sourceReportId?: unknown }).sourceReportId;
		return typeof source === "string" ? source : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A later return of a site can create a second report. Preserve each one's
 * history and derived reports, counting a shared report once even if many
 * cases joined it. A derived report without a source belongs to the case's
 * first primary report.
 */
async function siteReports(members: readonly CampaignSite[], listReports: NonNullable<DossierDependencies["listReports"]>) {
	const selected = new Map<bigint, AbuseReport>();
	const primary = new Set(members.map((member) => member.reportId));
	for (const [submissionId, observed] of Map.groupBy(members, (member) => member.submissionId)) {
		const own = await listReports(submissionId);
		const first = own.find((report) => !report.idempotencyKey)?.id.toString();
		for (const report of own) {
			if (primary.has(report.id)) {
				selected.set(report.id, report);
			} else if (report.idempotencyKey) {
				const source = (await derivedFrom(report)) ?? first;
				if (observed.some((member) => member.reportId.toString() === source)) selected.set(report.id, report);
			}
		}
	}
	// A joined case can be the only campaign member for that report.
	for (const id of primary) {
		if (selected.has(id)) continue;
		const report = await AbuseRepository.getReport(id);
		if (report) selected.set(id, report);
	}
	return selected.values();
}

/**
 * Everything an authority needs about one campaign, read from what the case
 * records hold: each site with its takedown reports and evidence files, the
 * indicators that link the sites, and for each provider how an investigator
 * reaches its records. Nothing in it is generated; every value is stored data.
 */
export async function buildDossier(campaignId: bigint, dependencies: DossierDependencies = {}): Promise<Dossier> {
	const listMembers = dependencies.listMembers ?? ((id: bigint) => CampaignRepository.listMembers(id));
	const loadSubmission = dependencies.loadSubmission ?? SubmissionsEntity.get;
	const listReports = dependencies.listReports ?? AbuseRepository.listReportsForSubmission;
	const listRoutes = dependencies.listRoutes ?? AbuseRepository.listRoutes;
	const listTargets = dependencies.listTargets ?? AbuseRepository.listTargets;
	const listRuns = dependencies.listRuns ?? AbuseRepository.listProviderRunsForReport;
	const listArtifacts = dependencies.listArtifacts ?? ArtifactsEntity.listForSubmission;
	const listMail = dependencies.listMail ?? AbuseRepository.listMailForReport;
	const listEvents = dependencies.listEvents ?? AbuseRepository.listNonJobEvents;
	const listReportArtifacts = dependencies.listReportArtifacts ?? AbuseRepository.listArtifactMetadata;
	const members = await listMembers(campaignId);
	const siteGroups = groupMembersBySite(members);

	const sites: DossierSite[] = [];
	const claims: Array<{ site: string; claim: InfrastructureClaim }> = [];
	for (const group of siteGroups) {
		const member = group.primary;
		const submission = await loadSubmission(member.submissionId);
		const reports: DossierProviderReport[] = [];
		const correspondence: DossierMail[] = [];
		const impersonates = new Set<string>();
		let reportText: string | undefined;
		for (const report of await siteReports(group.members, listReports)) {
			if (report.legalBrandUrl) impersonates.add(hostOf(report.legalBrandUrl));
			if (report.id === member.reportId && report.description) reportText = report.description;
			const [routes, targets, runs, mails, artifacts, events] = await Promise.all([
				listRoutes(report.id), listTargets(report.id), listRuns(report.id), listMail(report.id), listReportArtifacts(report.id), listEvents(report.id),
			]);
			const messagesByRoute = Map.groupBy(mails, (message) => message.routeId);
			const eventsByRoute = Map.groupBy(events, (event) => event.routeId);
			const targetById = new Map(targets.map((target) => [target.id, target]));
			const isDerivedExfil = Boolean(report.idempotencyKey?.startsWith("exfil:"));
			const isFalsePositiveThirdPartyTarget = (targetId: bigint | null | undefined): boolean => {
				if (!isDerivedExfil || targetId === null || targetId === undefined) return false;
				const normalized = targetById.get(targetId)?.normalizedTarget;
				return Boolean(normalized && thirdPartyServiceOf(normalized));
			};
			const isRelevantRoute = (route: (typeof routes)[number]): boolean => {
				if (isAuthorityRoute(route) || isPreservationRoute(route)) return false;
				if (isFalsePositiveThirdPartyTarget(route.targetId)) return false;
				const source = text(record(route.resolverProvenance).source);
				if (isNonRecordHolderProvider({
					providerRegistryKey: route.providerRegistryKey,
					providerDisplayName: route.providerDisplayName,
					verifiedEmail: route.verifiedEmail,
					...(source ? { source } : {}),
				})) return false;
				return true;
			};
			const providerRoutes = new Map(routes.filter(isRelevantRoute).map((route) => [route.id, route]));
			for (const mail of mails) {
				const route = providerRoutes.get(mail.routeId);
				if (!route) continue;
				const includeRaw = mail.rawArtifactId !== null && (mail.direction !== "outbound" || mail.status === "sent");
				const raw = includeRaw ? artifacts.find((artifact) => artifact.id === mail.rawArtifactId) : undefined;
				correspondence.push({
					reportId: report.id.toString(),
					routeId: route.id.toString(),
					status: mail.status,
					...(mail.classification ? { classification: mail.classification } : {}),
					direction: mail.direction,
					occurredAt: mail.occurredAt.toISOString(),
					provider: route.providerDisplayName,
					...(mail.fromAddress ? { from: mail.fromAddress } : {}),
					to: mail.toAddresses,
					...(mail.subject ? { subject: mail.subject } : {}),
					...(raw ? { raw: { artifactId: raw.id.toString(), sha256: raw.sha256, size: raw.size } } : mail.textBody ? { text: mail.textBody } : {}),
				});
			}
			for (const route of providerRoutes.values()) {
				const claim = routeInfrastructure(route);
				if (claim) claims.push({ site: member.url, claim });
				const outcome = routeOutcomeOf({
					routeType: route.routeType,
					status: route.status,
					createdAt: route.createdAt,
					...routeEventFacts(eventsByRoute.get(route.id) ?? []),
					messages: messagesByRoute.get(route.id) ?? [],
				});
				const delivered = wasDelivered(outcome.verdict) ? outcome.sentAt : undefined;
				const receipt = runs.find((candidate) => candidate.routeId === route.id && candidate.confirmationId);
				const channel: DossierProviderReport["channel"] = route.routeType === "email" ? "email" : route.routeType === "provider_submission" ? "form" : "none";
				reports.push({
					routeId: route.id.toString(),
					provider: route.providerDisplayName,
					target: targetById.get(route.targetId)?.normalizedTarget ?? "",
					channel,
					...(route.verifiedEmail ? { contact: route.verifiedEmail } : {}),
					status: dossierReportStatus(route.status, outcome.verdict, channel),
					...(delivered ? { reportedAt: delivered.toISOString() } : {}),
					...(receipt?.confirmationId ? { confirmationId: receipt.confirmationId } : {}),
				});
			}
		}
		const observed = await siteObservations(group, {
			listArtifacts,
			loadSubmission: async (id) => id === member.submissionId ? submission : loadSubmission(id),
		});
		const route = memberRoute(submission, member);
		const verdict = verdictOf(route, member);
		const visit = visitOf(route);
		const registered = registeredAt(submission);
		const registrar = registrarName(submission);
		// A case without a recorded chain showed its one site every page it captured.
		const shown = (submission?.data.kind === "website" ? sitePages(submission.data.website, member.site) : [])
			?? observed.evidence.flatMap((file) => screenshotPage(file.name) ?? []);
		const pages = [...shown, ...(member.page ? [member.page] : [])]
			.filter((page, index, all) => all.findIndex((other) => comparePages(other, page) === 0) === index)
			.sort(comparePages);
		sites.push({
			key: memberKey(member),
			...observed,
			submissionId: member.submissionId.toString(),
			reportId: member.reportId.toString(),
			url: member.url,
			...(member.page ? { page: member.page } : {}),
			pages,
			host: hostOf(member.url),
			firstSeenAt: group.firstSeenAt.toISOString(),
			...(registered ? { registeredAt: registered } : {}),
			...(registrar ? { registrar } : {}),
			dns: siteDns(submission),
			dataDestinations: dataDestinations(route),
			...(verdict ? { verdict } : {}),
			...(visit ? { visit } : {}),
			...(reportText ? { reportText } : {}),
			impersonates: [...new Set([...impersonates, ...(verdict?.impersonates ? [verdict.impersonates.name] : [])])].sort(),
			reports,
			correspondence: correspondence.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)),
		});
	}

	const indicatorMap = new Map<string, DossierIndicator>();
	for (const site of sites) {
		for (const indicator of site.indicators) {
			if (indicator.kind === "operator_server" && indicator.value.startsWith("host:") && thirdPartyServiceOf(indicator.value.slice("host:".length))) {
				continue;
			}
			const key = indicatorKey(indicator);
			const entry = indicatorMap.get(key) ?? { kind: indicator.kind, value: indicator.value, links: indicator.links, evidence: indicator.evidence, sites: [] };
			if (!entry.sites.includes(site.url)) entry.sites.push(site.url);
			indicatorMap.set(key, entry);
		}
	}
	const kindOrder = campaignIndicatorKinds;
	const indicators = [...indicatorMap.values()].sort((a, b) =>
		kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || b.sites.length - a.sites.length || a.value.localeCompare(b.value));

	for (const indicator of indicators) {
		const claim = indicatorInfrastructure(indicator);
		if (claim) for (const site of indicator.sites) claims.push({ site, claim });
	}
	const infrastructure = mergeInfrastructure(claims);

	const dataRequested = new Set<string>();
	const requestedFields = [
		...indicators.flatMap((indicator) => Array.isArray(indicator.evidence.matchedFields) ? indicator.evidence.matchedFields : []),
		...sites.flatMap((site) =>
			site.dataDestinations
				.filter((destination) => {
					if (destination.brandOwned) return false;
					try {
						return !thirdPartyServiceOf(new URL(destination.url).hostname);
					} catch {
						return true;
					}
				})
				.flatMap((destination) => destination.fields),
		),
	];
	const fieldNames = [...new Set(requestedFields.filter((field): field is string => typeof field === "string" && Boolean(FIELD_LABELS[field])))];
	for (const field of fieldNames) dataRequested.add(FIELD_LABELS[field]!);
	const seen = members.map((member) => member.createdAt.toISOString()).sort();
	const now = (dependencies.now ?? (() => new Date()))();
	return {
		campaignId: campaignId.toString(),
		generatedAt: now.toISOString(),
		firstSeenAt: seen[0] ?? now.toISOString(),
		lastSeenAt: seen.at(-1) ?? now.toISOString(),
		sites,
		indicators,
		infrastructure,
		impersonates: [...new Set(sites.flatMap((site) => site.impersonates))].sort(),
		dataRequested: [...dataRequested],
		requestedFields: fieldNames,
	};
}

/**
 * The dossier an authority receives: as buildDossier, with every state of the
 * infrastructure looked up. Views that show no infrastructure use buildDossier.
 */
export async function buildReferralDossier(campaignId: bigint, dependencies: DossierDependencies = {}): Promise<Dossier> {
	const dossier = await buildDossier(campaignId, dependencies);
	return { ...dossier, infrastructure: await locateInfrastructure(dossier.infrastructure, dependencies.lookupNetwork) };
}
