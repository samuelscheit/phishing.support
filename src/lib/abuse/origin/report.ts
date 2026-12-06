import { SubmissionsEntity } from "../../db/entities/submissions";
import { queryRDAPDomain } from "../../website/info/info";
import { createWebsiteSubmission, type WebsiteSubmission, type WebsiteSubmissionOptions } from "../../submissions/website";
import { fairKeyOfCaseId } from "../../website/visit_queue/queue";
import { normalizeDomain, registrableDomain } from "../security/security";
import { getProviderSubmissionProviderForMailbox, providerContactRoute } from "../providers";
import { AbuseRepository } from "../repository";
import type { Job } from "../schema";
import { parseJobBigInt, throwIfAborted } from "../worker/shared";
import { queueRouteDelivery } from "../worker/schedule";
import { parseCloudflareOriginDisclosure } from "./disclosure";
import { capturedKitFacts } from "./kit_facts";
import { isKitSiblingSeed } from "./kit_job";
import { containingNetworkPrefix, resolveOriginHostNetworks } from "./network";
import { discoverSiblingDomains, type SiblingDiscoveryResult } from "./siblings";
import { originVerificationTargets } from "./verification_targets";
import { MAX_HISTORICAL_RESOLUTIONS, originSweepProgressSchema, readOriginHostSnapshot, type HistoricalResolution, type OriginDiscovery, type OriginHostSnapshot, type OriginSweepProgress } from "./snapshot";
import type { OriginProof } from "./proof";
import { findOriginServers, MAX_ORIGIN_RESULTS, originSweepAddresses, planOriginSweep, SWEEP_SLICE_ADDRESSES, type OriginSweepPlan, type OriginVerificationTarget } from "./sweep";
import { passiveDnsHistory, passiveDnsSourceLabel, type PassiveDnsHistory } from "../../network/passive_dns";
import { asHolderName } from "../../network/ripestat";
import { errorSummary } from "../../util/error_text";
import { scheduleLivenessChecks } from "../../liveness/schedule";
import { snippet } from "../../util/text";

const ORIGIN_ROUTE_PROVIDER_KEY = "origin-host-email";
const ORIGIN_EVIDENCE_KIND = "origin_host_evidence";
const ORIGIN_EVIDENCE_NAME = "origin-host-evidence.txt";
const MAX_ERRORS = 100;

export type OriginHostReportDependencies = {
	resolveNetworks?: typeof resolveOriginHostNetworks;
	findServers?: typeof findOriginServers;
	discoverSiblings?: typeof discoverSiblingDomains;
	createSiblingSubmission?: (options: WebsiteSubmissionOptions) => Promise<WebsiteSubmission>;
	kitFacts?: typeof capturedKitFacts;
	registeredAt?: (domain: string) => Promise<string | undefined>;
	passiveDns?: typeof passiveDnsHistory;
	/** Addresses one invocation sweeps before queueing its successor. */
	sliceAddresses?: number;
};

/**
 * Before sweeping millions of addresses, check the few the domain (or its
 * site) resolved to before it moved behind Cloudflare. Only addresses inside
 * the host's validated networks are this host's; each must prove itself like
 * a swept one (certificate and exact kit bytes). Those that do not are kept as
 * unverified history: the site may have moved on from them.
 */
async function dnsHistoryProgress(params: {
	domain: string;
	networks: OriginSweepProgress["networks"];
	errors: readonly string[];
	verificationTargets: readonly OriginVerificationTarget[];
	signal?: AbortSignal;
}, dependencies: OriginHostReportDependencies): Promise<OriginSweepProgress> {
	const errors = [...params.errors];
	let history: PassiveDnsHistory = { hosts: [], sources: [], records: [], errors: [], quotaExhausted: false };
	// Without a validated network no address could be attributed to the host; save the lookup quota.
	if (params.networks.length) {
		try {
			history = await (dependencies.passiveDns ?? passiveDnsHistory)(params.domain, { signal: params.signal });
		} catch (error) {
			throwIfAborted(params.signal);
			errors.push(`passive DNS: ${errorSummary(error)}`);
		}
	}
	errors.push(...history.errors);
	const inNetwork = history.records.flatMap((record) => {
		const network = containingNetworkPrefix(record.ip, params.networks);
		return network ? [{ record, network }] : [];
	});
	const addresses = [...new Set(inNetwork.map(({ record }) => record.ip))];
	let servers: OriginSweepProgress["servers"] = [];
	if (addresses.length) {
		try {
			servers = (await (dependencies.findServers ?? findOriginServers)({
				domain: params.domain,
				addresses,
				verificationTargets: params.verificationTargets,
				signal: params.signal,
			})).map((server) => ({ ...server, discovery: "dns_history" as const }));
		} catch (error) {
			throwIfAborted(params.signal);
			errors.push(`DNS history check: ${errorSummary(error)}`);
		}
	}
	const verified = new Set(servers.map(({ ip }) => ip));
	return {
		networks: params.networks,
		offset: 0,
		servers,
		dnsHistory: { hosts: history.hosts, sources: history.sources, recordsFound: history.records.length },
		historicalResolutions: inNetwork
			.filter(({ record }) => !verified.has(record.ip))
			.slice(0, MAX_HISTORICAL_RESOLUTIONS)
			.map(({ record: { type: _type, ...record }, network }) => ({ ...record, ...network })),
		errors: errors.slice(0, MAX_ERRORS),
	};
}

function providerLabel(disclosed: string | undefined, networks: OriginSweepProgress["networks"], recipient: string): string {
	if (disclosed?.trim()) return snippet(disclosed, 200);
	const holders = [...new Set(networks.map(({ holder }) => asHolderName(holder)))];
	return holders.join(" / ").slice(0, 200) || recipient.split("@")[1]!;
}

function cloudflareReportId(subject: string | null): string | undefined {
	return subject?.match(/\b([a-f0-9]{16})\b/i)?.[1]?.toLowerCase();
}

/** Registration time of a domain's registrable parent, from the case capture or a fresh RDAP query. */
async function domainRegisteredAt(domain: string): Promise<string | undefined> {
	const registrable = registrableDomain(domain) ?? domain;
	const registration = (await queryRDAPDomain(registrable))?.events.registration;
	const parsed = registration ? new Date(registration) : undefined;
	return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : undefined;
}

async function submissionRegisteredAt(submissionId: bigint): Promise<string | undefined> {
	const submission = await SubmissionsEntity.get(submissionId);
	const registration = submission?.data.kind === "website" ? submission.data.website.whois?.rdap?.events.registration : undefined;
	const parsed = registration ? new Date(registration) : undefined;
	return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function historicalSighting(resolution: HistoricalResolution): string {
	return `${resolution.firstSeen ? `first seen ${resolution.firstSeen}, ` : ""}last seen ${resolution.lastSeen} (${resolution.sources.map(passiveDnsSourceLabel).join(", ")})`;
}

const ORIGIN_DISCOVERY_LABEL: Readonly<Record<OriginDiscovery, string>> = {
	tls_sweep: "the TLS sweep",
	dns_history: "the DNS history",
	bypass_dns: "a DNS name that skips the proxy",
	campaign_site: "another site of the same campaign",
};

const MATCH_LABEL: Readonly<Record<OriginProof["matches"][number]["kind"], string>> = {
	page_body: "captured page",
	page_structure: "captured page template",
	kit_file: "captured kit file",
	payload: "reported payload",
};

function originHostEvidence(snapshot: OriginHostSnapshot): Buffer {
	const certificateLines = (certificate: NonNullable<OriginHostSnapshot["servers"][number]["certificate"]>) => [
		`  names: ${certificate.names.join(", ")}`,
		`  issuer: ${certificate.issuer}`,
		`  validity: ${certificate.notBefore} to ${certificate.notAfter}`,
		`  SHA-256: ${certificate.fingerprint256}`,
	];
	const proxy = snapshot.proxy ?? "Cloudflare";
	const lines = [
		`${proxy} origin-host evidence for ${snapshot.originalDomain}`,
		snapshot.sourceMessageId
			? `Source provider message: ${snapshot.sourceMessageId}`
			: `Found by us: ${snapshot.discovery?.candidatesChecked ?? 0} candidate addresses checked for the captured site (passive DNS, names that skip the proxy, the campaign's other sites)`,
		`Observed: ${snapshot.observedAt}`,
		`Hosting abuse contact: ${snapshot.recipient}`,
		...(snapshot.cloudflareReportId ? [`Cloudflare report: ${snapshot.cloudflareReportId}`] : []),
		...(snapshot.originalDomainRegisteredAt ? [`${snapshot.originalDomain} registered: ${snapshot.originalDomainRegisteredAt}`] : []),
		"",
		"Validated networks:",
		...(snapshot.networks.length
			? snapshot.networks.map((network) => `AS${network.asn} ${network.holder} (${network.prefixes.length} announced IPv4/IPv6 prefixes; matched through ${network.discoverySources.join(", ")})`)
			: ["No ASN was validated against the disclosed abuse mailbox."]),
		...(snapshot.discovery?.censysUnavailable ? [`Censys: ${snapshot.discovery.censysUnavailable}`] : []),
		"",
		snapshot.dnsHistory.hosts.length
			? `DNS history (passive DNS: ${snapshot.dnsHistory.sources.map(passiveDnsSourceLabel).join(", ")}) of ${snapshot.dnsHistory.hosts.join(", ")}: ${snapshot.dnsHistory.recordsFound} public addresses; those inside the validated networks were checked before any sweep`
			: "DNS history: not consulted",
		snapshot.servers.some(({ discovery }) => discovery !== "tls_sweep")
			? `TLS sweep: not run; ${snapshot.sourceMessageId ? "the DNS history" : "our own discovery"} led to a verified origin server${snapshot.scan.totalAddresses ? ` (${snapshot.scan.totalAddresses} public IPv4 addresses would have been swept)` : ""}`
			: `TLS sweep (completed ${snapshot.scan.completedAt}): ${snapshot.scan.addressesScanned} of ${snapshot.scan.totalAddresses} public IPv4 addresses${snapshot.scan.truncated ? " (capped)" : ""}`,
		...snapshot.scan.selectedPrefixes.map(({ asn, prefix }) => `- AS${asn} ${prefix}`),
		"",
		"Servers that serve the captured site when asked for it directly (not through the proxy):",
		...(snapshot.servers.length ? snapshot.servers.flatMap((server) => [
			`- ${server.ip}${server.asn ? ` AS${server.asn}` : ""}${server.prefix ? ` ${server.prefix}` : ""}; found through ${ORIGIN_DISCOVERY_LABEL[server.discovery]}`,
			...(server.host ? [`  located: ${[server.host.city, server.host.country ?? server.host.countryCode].filter(Boolean).join(", ") || "unknown"} (Censys, ${server.host.observedAt})${server.host.asName ? `; ${server.host.asName}` : ""}`] : []),
			...(server.host?.services.length ? [`  services: ${server.host.services.map(({ port, protocol, software }) => `${port}/${protocol}${software.length ? ` (${software.join(", ")})` : ""}`).join("; ")}`] : []),
			...(server.host?.names.length ? [`  other names on it (Censys): ${server.host.names.join(", ")}`] : []),
			...(server.proof ? [
				`  proof: GET ${server.proof.url} pinned to ${server.ip} at ${server.proof.requestedAt}: HTTP ${server.proof.status}${server.proof.server ? `, Server: ${server.proof.server}` : ""}, body SHA-256 ${server.proof.responseSha256}`,
				...server.proof.matches.map((match) => `  matches the case's ${MATCH_LABEL[match.kind]} (SHA-256 ${match.sha256}) at ${match.url}`),
				`  check: curl -sk ${server.proof.scheme === "https" ? `--resolve ${snapshot.originalDomain}:443:${server.ip}` : `--resolve ${snapshot.originalDomain}:80:${server.ip}`} ${server.proof.url}`,
			] : ["  returned exact captured kit bytes"]),
			...(server.certificate ? [...certificateLines(server.certificate), `  check: openssl s_client -connect ${server.ip}:443 -servername ${snapshot.originalDomain}`] : []),
		]) : ["- none found"]),
		...(snapshot.historicalResolutions.length ? [
			"",
			"Historical addresses inside the validated networks (UNVERIFIED: they did not serve the site when checked, and may since belong to another customer):",
			...snapshot.historicalResolutions.map((resolution) => `- ${resolution.ip} AS${resolution.asn} ${resolution.prefix}: ${resolution.host} ${historicalSighting(resolution)}`),
		] : []),
		"",
		"Captured kit:",
		`- abuse: ${snapshot.kit.abuse ?? "unspecified"}`,
		...(snapshot.kit.evidenceQuote ? [`- page text: "${snapshot.kit.evidenceQuote}"`] : []),
		`- collects: ${snapshot.kit.collects.join(", ") || "not determined from the first page"}`,
		...(snapshot.kit.exfiltrationTargets.length ? [`- exfiltration backends: ${snapshot.kit.exfiltrationTargets.join(", ")}`] : []),
		"",
		"Captured kit fingerprints searched on urlscan.io:",
		...(snapshot.fingerprints.length
			? snapshot.fingerprints.map((fingerprint) => `- ${fingerprint.sha256} ${fingerprint.kind.replace("_", " ")} ${fingerprint.size} bytes ${fingerprint.url}`)
			: ["- none"]),
		"",
		"Sibling domains confirmed by both a matching kit hash and the origin certificate:",
		...(snapshot.siblings.length
			? snapshot.siblings.flatMap((sibling) => [
				`- ${sibling.domain} at ${sibling.originIp}; submission ${sibling.submissionId}${sibling.registeredAt ? `; registered ${sibling.registeredAt}` : ""}`,
				`  hashes: ${sibling.matchingHashes.join(", ")}`,
				...certificateLines(sibling.certificate),
			])
			: ["- none"]),
		...(snapshot.errors.length ? ["", "Non-fatal discovery errors:", ...snapshot.errors.map((error) => `- ${error}`)] : []),
	];
	return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

async function ensureDelivery(reportId: bigint, routeId: bigint, snapshot: OriginHostSnapshot): Promise<void> {
	const existingEvidence = await AbuseRepository.listRouteArtifacts(routeId, [ORIGIN_EVIDENCE_KIND]);
	if (existingEvidence.length === 0) {
		await AbuseRepository.saveRouteArtifactOnce({
			reportId,
			routeId,
			name: ORIGIN_EVIDENCE_NAME,
			kind: ORIGIN_EVIDENCE_KIND,
			mimeType: "text/plain",
			buffer: originHostEvidence(snapshot),
			metadata: snapshot.sourceMessageId ? { source: "cloudflare_origin_disclosure", sourceMessageId: snapshot.sourceMessageId } : { source: "origin_discovery" },
		});
	}
	const route = await AbuseRepository.getRoute(routeId);
	if (route) await queueRouteDelivery(route);
}

/**
 * Execute one immutable Cloudflare host disclosure from evidence to a normal
 * email route. The TLS sweep can cover millions of addresses, so each
 * invocation sweeps one slice and hands its progress to a successor job;
 * discovery and the route are built only after the last slice.
 */
export async function reportOriginHost(params: {
	reportId: bigint;
	messageId: bigint;
	progress?: OriginSweepProgress;
	/** The running job, so its successor is not treated as its duplicate. */
	jobId?: bigint;
	signal?: AbortSignal;
}, dependencies: OriginHostReportDependencies = {}): Promise<void> {
	const message = await AbuseRepository.getMailMessage(params.messageId);
	if (!message || message.reportId !== params.reportId || message.direction !== "inbound" || message.kind !== "provider_api") return;
	const sourceRoute = await AbuseRepository.getRoute(message.routeId);
	if (!sourceRoute || sourceRoute.providerRegistryKey !== "cloudflare") return;
	const disclosure = parseCloudflareOriginDisclosure(message.textBody);
	if (!disclosure) return;
	const sourceTarget = await AbuseRepository.getTarget(sourceRoute.targetId);
	const report = await AbuseRepository.getReport(params.reportId);
	if (!sourceTarget || !report) return;
	const originalDomain = sourceTarget.targetType === "domain" ? normalizeDomain(sourceTarget.normalizedTarget) : undefined;
	if (!originalDomain) throw new Error("Cloudflare origin disclosure is not attached to a valid domain target.");
	const routeKey = `origin-host:${disclosure.recipient}`;

	// A retry after route creation reuses the immutable snapshot and only repairs
	// a missing artifact/job. Never run a second network scan or alter sent prose.
	const reportRoutes = await AbuseRepository.listRoutes(params.reportId);
	const existing = reportRoutes.find((route) => route.routeKey === routeKey);
	if (existing) {
		const snapshot = readOriginHostSnapshot(existing.resolutionSnapshot);
		if (!snapshot) throw new Error("Existing origin-host route has an invalid immutable snapshot.");
		await ensureDelivery(params.reportId, existing.id, snapshot);
		return;
	}

	throwIfAborted(params.signal);
	const verificationTargets = await originVerificationTargets(report.submissionId, originalDomain);
	let progress = params.progress;
	if (!progress) {
		let networks: OriginSweepProgress["networks"] = [];
		let errors: string[];
		try {
			const resolution = await (dependencies.resolveNetworks ?? resolveOriginHostNetworks)(disclosure.recipient, params.signal);
			networks = resolution.networks;
			errors = resolution.errors;
		} catch (error) {
			errors = [`network attribution: ${errorSummary(error)}`];
		}
		progress = await dnsHistoryProgress({ domain: originalDomain, networks, errors, verificationTargets, signal: params.signal }, dependencies);
	}
	const sweepPlan = planOriginSweep(progress.networks.flatMap((network) =>
		network.prefixes.map((prefix) => ({ asn: network.asn, prefix }))
	));
	// An origin the domain's own DNS history led to is proved like a swept one;
	// sweeping millions of addresses after it would only hold the report back.
	const foundInHistory = progress.servers.some(({ discovery }) => discovery === "dns_history");
	if (!foundInHistory && progress.offset < sweepPlan.addressCount) {
		const slice = originSweepAddresses(sweepPlan, progress.offset, dependencies.sliceAddresses ?? SWEEP_SLICE_ADDRESSES);
		const servers = [...progress.servers];
		const errors = [...progress.errors];
		try {
			servers.push(...await (dependencies.findServers ?? findOriginServers)({
				domain: originalDomain,
				addresses: slice,
				verificationTargets,
				maxResults: MAX_ORIGIN_RESULTS - servers.length,
				signal: params.signal,
			}).then((found) => found.map((server) => ({ ...server, discovery: "tls_sweep" as const }))));
		} catch (error) {
			throwIfAborted(params.signal);
			errors.push(`TLS sweep at offset ${progress.offset}: ${errorSummary(error)}`);
		}
		const next: OriginSweepProgress = {
			...progress,
			offset: progress.offset + slice.length,
			servers: servers.slice(0, MAX_ORIGIN_RESULTS),
			errors: errors.slice(0, MAX_ERRORS),
		};
		if (next.offset < sweepPlan.addressCount) {
			await AbuseRepository.enqueueJob({
				jobType: "report_origin_host",
				reportId: params.reportId,
				payload: { messageId: params.messageId.toString(), progress: next },
				dedupeKey: `origin-host-sweep:${params.messageId.toString()}`,
				...(params.jobId === undefined ? {} : { successorOf: params.jobId }),
			});
			return;
		}
		progress = next;
	}
	const source: OriginHostSource = {
		recipient: disclosure.recipient,
		...(disclosure.providerLabel ? { providerLabel: disclosure.providerLabel } : {}),
		message: { id: message.id, subject: message.subject },
		observedAt: message.occurredAt,
	};
	await completeOriginHostReport({ report, source, sourceTarget, originalDomain, routeKey, reportRoutes, progress, sweepPlan, signal: params.signal }, dependencies);
}

/**
 * Who named the site's host, or how we found it: Cloudflare's reply naming
 * its abuse mailbox (`message`), or our own discovery, which proved a server
 * and took the mailbox from the server's address (`discovery`).
 */
export type OriginHostSource = {
	recipient: string;
	providerLabel?: string;
	message?: { id: bigint; subject: string | null };
	discovery?: NonNullable<OriginHostSnapshot["discovery"]>;
	/** The proxy in front of the site, when not Cloudflare. */
	proxy?: string;
	observedAt: Date;
};

export type OriginHostReport = NonNullable<Awaited<ReturnType<typeof AbuseRepository.getReport>>>;
export type OriginHostTarget = NonNullable<Awaited<ReturnType<typeof AbuseRepository.getTarget>>>;

/**
 * Turn what is known about the site's server into the report to its host:
 * the kit's sibling domains on the same server, the immutable snapshot, the
 * server's target and the route to the host's abuse mailbox with its
 * evidence, delivered through the route's normal channel. A host already
 * reported for the case is not reported again.
 */
export async function completeOriginHostReport(params: {
	report: OriginHostReport;
	source: OriginHostSource;
	sourceTarget: OriginHostTarget;
	originalDomain: string;
	routeKey: string;
	reportRoutes: Awaited<ReturnType<typeof AbuseRepository.listRoutes>>;
	progress: OriginSweepProgress;
	sweepPlan: OriginSweepPlan;
	signal?: AbortSignal;
}, dependencies: OriginHostReportDependencies): Promise<void> {
	const { report, source, sourceTarget, originalDomain, progress, sweepPlan } = params;
	const errors = [...progress.errors];
	const servers = progress.servers;
	// A staff-created or resolver-created route may already have reported this
	// exact disclosed mailbox. Continue discovery so sibling cases are created,
	// but never send a second complaint to the same recipient for one report.
	const recipientAlreadyReported = params.reportRoutes.some((route) => route.verifiedEmail === source.recipient);

	let siblingDiscovery: SiblingDiscoveryResult = { fingerprints: [], candidateCount: 0, confirmed: [], errors: [] };
	if (report.submissionId && await isKitSiblingSeed(report.submissionId)) {
		try {
			siblingDiscovery = await (dependencies.discoverSiblings ?? discoverSiblingDomains)({
				submissionId: report.submissionId,
				originalDomain,
				originServers: servers,
				signal: params.signal,
			});
			errors.push(...siblingDiscovery.errors);
		} catch (error) {
			errors.push(`sibling discovery: ${errorSummary(error)}`);
		}
	}

	const registeredAt = dependencies.registeredAt ?? domainRegisteredAt;
	const siblingSubmissions: OriginHostSnapshot["siblings"] = [];
	const createSibling = dependencies.createSiblingSubmission ?? createWebsiteSubmission;
	const siblingFairKey = await fairKeyOfCaseId(report.submissionId);
	for (const sibling of siblingDiscovery.confirmed) {
		try {
			throwIfAborted(params.signal);
			const { id: submissionId } = await createSibling({
				url: sibling.url,
				source: `origin-sibling:${report.submissionId?.toString() ?? "standalone"}:${source.message?.id.toString() ?? `discovery:${sourceTarget.id.toString()}`}`,
				reporterIp: report.requesterIp ?? undefined,
				reporterCountry: report.requesterCountry ?? undefined,
				reporterHeaders: report.requesterHeaders ?? undefined,
				fairKey: siblingFairKey,
			});
			const siblingRegisteredAt = await registeredAt(sibling.domain).catch(() => undefined);
			siblingSubmissions.push({ ...sibling, ...(siblingRegisteredAt ? { registeredAt: siblingRegisteredAt } : {}), submissionId: submissionId.toString() });
		} catch (error) {
			errors.push(`sibling ${sibling.domain}: ${errorSummary(error)}`);
		}
	}

	let kit: OriginHostSnapshot["kit"] = { collects: [], exfiltrationProbed: false, exfiltrationTargets: [] };
	let originalDomainRegisteredAt: string | undefined;
	if (report.submissionId) {
		try {
			kit = await (dependencies.kitFacts ?? capturedKitFacts)(report.submissionId);
		} catch (error) {
			errors.push(`kit facts: ${errorSummary(error)}`);
		}
		originalDomainRegisteredAt = await submissionRegisteredAt(report.submissionId).catch(() => undefined);
	}
	originalDomainRegisteredAt ??= await registeredAt(originalDomain).catch(() => undefined);

	const reportConfirmationId = source.message ? cloudflareReportId(source.message.subject) : undefined;
	const verified = new Set(servers.map(({ ip }) => ip));
	const snapshot: OriginHostSnapshot = {
		kind: "cloudflare_origin_host",
		version: 3,
		recipient: source.recipient,
		providerLabel: providerLabel(source.providerLabel, progress.networks, source.recipient),
		originalDomain,
		...(originalDomainRegisteredAt ? { originalDomainRegisteredAt } : {}),
		...(source.proxy ? { proxy: source.proxy } : {}),
		...(source.message ? { sourceMessageId: source.message.id.toString() } : {}),
		...(source.discovery ? { discovery: source.discovery } : {}),
		...(reportConfirmationId ? { cloudflareReportId: reportConfirmationId } : {}),
		observedAt: source.observedAt.toISOString(),
		networks: progress.networks,
		scan: {
			addressesScanned: Math.min(progress.offset, sweepPlan.addressCount),
			totalAddresses: sweepPlan.totalAddresses,
			truncated: sweepPlan.truncated,
			selectedPrefixes: progress.offset ? sweepPlan.selectedPrefixes : [],
			completedAt: new Date().toISOString(),
		},
		servers: servers.map((server) => {
			const network = containingNetworkPrefix(server.ip, progress.networks);
			return { ...server, ...(network ? { asn: network.asn, prefix: network.prefix } : {}) };
		}).sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true })),
		dnsHistory: progress.dnsHistory,
		// The sweep can prove an address history could not (it answered again); it is no longer history then.
		historicalResolutions: progress.historicalResolutions.filter(({ ip }) => !verified.has(ip)),
		kit,
		fingerprints: siblingDiscovery.fingerprints,
		siblingCandidateCount: siblingDiscovery.candidateCount,
		siblings: siblingSubmissions,
		errors: errors.slice(0, MAX_ERRORS),
	};
	const observedUrls = [...new Set([
		...sourceTarget.observedUrls,
		...(sourceTarget.observedUrls.length ? [] : [`https://${originalDomain}/`]),
		...siblingSubmissions.map(({ url }) => url),
	])];
	if (recipientAlreadyReported) return;
	const routeTarget = servers[0]
		? await AbuseRepository.upsertDerivedTarget({
			reportId: report.id,
			normalizedTarget: snapshot.servers[0]!.ip,
			targetType: "ip",
			observedUrls,
			resolverSnapshot: snapshot,
			disposition: "cloudflare_origin_host",
		})
		: sourceTarget;
	if (routeTarget !== sourceTarget) await scheduleLivenessChecks(routeTarget.id);
	const resolverProvenance = snapshot.sourceMessageId
		? { source: "cloudflare_origin_disclosure", sourceMessageId: snapshot.sourceMessageId, networkValidation: "ripestat_abuse_contact_exact_match" }
		: { source: "origin_discovery", serverValidation: "captured_content_served_directly" };
	// A host whose mailbox a reviewed provider owns is reported through that provider (its form), like any resolved contact.
	const provider = getProviderSubmissionProviderForMailbox(snapshot.recipient);
	const route = await AbuseRepository.upsertResolvedRoute(routeTarget.id, provider
		? { ...providerContactRoute({ provider, email: snapshot.recipient, source: { resolverProvenance, resolutionSnapshot: snapshot } }), routeKey: params.routeKey }
		: {
			routeKey: params.routeKey,
			providerRegistryKey: ORIGIN_ROUTE_PROVIDER_KEY,
			providerDisplayName: snapshot.providerLabel,
			routeType: "email",
			verifiedEmail: snapshot.recipient,
			resolverProvenance,
			resolutionSnapshot: snapshot,
			status: "verified",
		});
	await ensureDelivery(report.id, route.id, snapshot);
	await AbuseRepository.recomputeReportStatus(report.id);
}

export async function reportOriginHostJob(job: Pick<Job, "id" | "payload">, reportId: bigint, signal?: AbortSignal): Promise<void> {
	const progress = job.payload?.progress === undefined ? undefined : originSweepProgressSchema.parse(job.payload.progress);
	await reportOriginHost({
		reportId,
		messageId: parseJobBigInt(job.payload?.messageId, "payload.messageId"),
		progress,
		jobId: job.id,
		signal,
	});
}
