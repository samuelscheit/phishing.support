import { and, desc, eq, inArray } from "drizzle-orm";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { loadContentReference, type ContentReference } from "../../liveness/content";
import { siteChecks, TAKEN_DOWN_STATES, type SiteCheck } from "../../liveness/schema";
import { cdnOfAsn } from "../../network/cdn";
import { censysHost, type CensysLookup } from "../../network/censys";
import { resolveHostAddresses } from "../../network/host_addresses";
import { hostRegistration } from "../../network/registered_domain";
import { ipNetwork } from "../../network/ripestat";
import { HOUR_MS } from "../../util/date_time";
import { AbuseRepository } from "../repository";
import { resolveIpTarget } from "../resolver/ip";
import type { ResolverDependencies } from "../resolver/types";
import { abuseTargets, type Job } from "../schema";
import { normalizeDomain } from "../security/security";
import { parseJobBigInt } from "../worker/shared";
import { originCandidates, type OriginCandidate, type OriginCandidateDependencies } from "./candidates";
import { mapConcurrent } from "./concurrency";
import { proveOrigin, type OriginProof, type OriginProofDependencies } from "./proof";
import { completeOriginHostReport, type OriginHostReportDependencies } from "./report";
import { readOriginHostSnapshot, type OriginDiscovery, type OriginSweepProgress } from "./snapshot";
import { MAX_ORIGIN_RESULTS, planOriginSweep } from "./sweep";

/** The record of one discovery run on the target: its outcome, the candidates and what proved one. */
export const ORIGIN_DISCOVERY_EVENT = "origin.discovery";

/**
 * Cloudflare's own platforms: a quick tunnel, a Worker, a Pages site or an
 * R2 bucket runs on Cloudflare itself, so there is no server behind it to find.
 */
const CLOUDFLARE_PLATFORM_SUFFIXES = ["trycloudflare.com", "workers.dev", "pages.dev", "r2.dev"];
/** A discovery whose passive DNS was out of quota runs again after this, at most `MAX_ATTEMPTS` times in all. */
const QUOTA_RETRY_MS = 6 * HOUR_MS;
const MAX_ATTEMPTS = 3;
/** Servers described by Censys at most: each lookup is quota. */
const MAX_CENSYS_LOOKUPS = 4;

export type OriginDiscoveryOutcome =
	| "found"
	| "not_found"
	| "retry_later"
	| "no_reference"
	| "no_contact"
	| "not_proxied"
	| "proxy_platform"
	| "already_known"
	| "not_applicable";

export type OriginDiscoveryDependencies = {
	candidates?: OriginCandidateDependencies;
	proof?: OriginProofDependencies;
	/** The proxy the domain resolves to now, by name, or undefined when it reaches a server of its own. */
	currentProxy?: (domain: string, signal?: AbortSignal) => Promise<string | undefined>;
	censys?: (ip: string, signal?: AbortSignal) => Promise<CensysLookup>;
	resolveIp?: typeof resolveIpTarget;
	resolver?: ResolverDependencies;
	report?: OriginHostReportDependencies;
	reference?: (params: { reportId: bigint; targetId: bigint; url: string }) => Promise<ContentReference>;
	now?: () => Date;
};

export function isProxyPlatformHost(domain: string): boolean {
	const normalized = normalizeDomain(domain) ?? domain.toLowerCase();
	if (CLOUDFLARE_PLATFORM_SUFFIXES.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`))) return true;
	const registration = hostRegistration(normalized);
	return registration !== undefined && "platformTenant" in registration;
}

async function resolvedProxy(domain: string, signal?: AbortSignal): Promise<string | undefined> {
	const [ip] = await resolveHostAddresses(domain, { families: [4], ...(signal ? { signal } : {}) });
	if (!ip) return undefined;
	return (await ipNetwork(ip)).asns.map(cdnOfAsn).find(Boolean);
}

async function caseReference(params: { reportId: bigint; targetId: bigint; url: string }): Promise<ContentReference> {
	const report = await AbuseRepository.getReport(params.reportId);
	const submission = report?.submissionId ? await SubmissionsEntity.get(report.submissionId) : undefined;
	const website = submission?.data.kind === "website" ? submission.data.website : undefined;
	return loadContentReference(params, website, report?.submissionId ?? null, await AbuseRepository.listEvents(params.reportId), {});
}

const DISCOVERY_OF_SOURCE: Readonly<Record<OriginCandidate["sources"][number]["kind"], OriginDiscovery>> = {
	passive_dns: "dns_history",
	dns_name: "bypass_dns",
	campaign_site: "campaign_site",
};

/** The networks of the proven servers, as an origin-host snapshot holds them. */
function provenNetworks(proven: ReadonlyArray<{ candidate: OriginCandidate }>): OriginSweepProgress["networks"] {
	const byAsn = new Map<number, OriginSweepProgress["networks"][number]>();
	for (const { candidate } of proven) {
		if (!candidate.asn) continue;
		const network = byAsn.get(candidate.asn) ?? { asn: candidate.asn, holder: candidate.holder ?? `AS${candidate.asn}`, prefixes: [], discoverySources: ["origin_discovery"] };
		if (candidate.prefix && !network.prefixes.includes(candidate.prefix)) network.prefixes.push(candidate.prefix);
		byAsn.set(candidate.asn, network);
	}
	return [...byAsn.values()];
}

/**
 * Find the server behind a reported site that a proxy (Cloudflare, Qrator,
 * …) hides, when no one named its host:
 *
 * 1. Only a domain that resolves to a proxy now, is not one of Cloudflare's
 *    own platforms (`trycloudflare.com` tunnels, Workers, Pages: no server
 *    exists), and has no origin host on record yet.
 * 2. Candidate addresses from free sources (`originCandidates`): passive
 *    DNS, names that skip the proxy, the campaign's other sites; proxies'
 *    own and non-public addresses never are.
 * 3. Each must prove itself (`proveOrigin`): asked for the site directly, it
 *    serves what the case captured. Without a capture to compare with,
 *    nothing can prove itself and nothing is asked.
 * 4. A proven server is described by Censys (location, network, services),
 *    its host's abuse contact is resolved from its address like any hosting
 *    address, and it is reported exactly as a host Cloudflare named
 *    (`completeOriginHostReport`), with the proof in the mail and evidence.
 *
 * Every run records its outcome and candidates as an `origin.discovery`
 * event. Passive DNS out of quota with nothing proven runs again later.
 */
export async function discoverOriginHost(params: { reportId: bigint; targetId: bigint; attempt?: number; jobId?: bigint; signal?: AbortSignal }, dependencies: OriginDiscoveryDependencies = {}): Promise<OriginDiscoveryOutcome> {
	const { signal } = params;
	const attempt = params.attempt ?? 1;
	const [report, target] = await Promise.all([AbuseRepository.getReport(params.reportId), AbuseRepository.getTarget(params.targetId)]);
	const domain = target?.targetType === "domain" && target.reportId === params.reportId ? normalizeDomain(target.normalizedTarget) : undefined;
	if (!report || !target || !domain || report.status === "canceled") return "not_applicable";
	const record = async (outcome: OriginDiscoveryOutcome, data: Record<string, unknown> = {}) => {
		await AbuseRepository.appendEvent({ reportId: report.id, targetId: target.id, eventType: ORIGIN_DISCOVERY_EVENT, data: { outcome, domain, attempt, ...data } });
		return outcome;
	};
	if (isProxyPlatformHost(domain)) return record("proxy_platform");
	const routes = await AbuseRepository.listRoutes(report.id);
	const known = routes.find((route) => readOriginHostSnapshot(route.resolutionSnapshot)?.originalDomain === domain);
	if (known) return record("already_known", { routeId: known.id.toString() });
	const proxy = await (dependencies.currentProxy ?? resolvedProxy)(domain, signal);
	if (!proxy) return record("not_proxied");

	const url = target.observedUrls[0] ?? `https://${domain}/`;
	const reference = await (dependencies.reference ?? caseReference)({ reportId: report.id, targetId: target.id, url });
	if (!reference.served.length && !reference.rendered.length && !reference.kitFiles.length) return record("no_reference", { proxy });

	const found = await originCandidates({ domain, reportId: report.id, ...(signal ? { signal } : {}) }, dependencies.candidates);
	const proofs = await mapConcurrent(found.candidates, 6, async (candidate) => {
		signal?.throwIfAborted();
		const proof = await proveOrigin({ ip: candidate.ip, domain, url, reference, ...(report.reportedUserAgent ? { userAgent: report.reportedUserAgent } : {}), ...(signal ? { signal } : {}) }, dependencies.proof);
		return proof ? { candidate, proof } : undefined;
	});
	const proven = proofs.filter((item): item is { candidate: OriginCandidate; proof: OriginProof } => item !== undefined).slice(0, MAX_ORIGIN_RESULTS);
	const summary = {
		proxy,
		candidates: found.candidates.map(({ ip, asn, holder, sources }) => ({ ip, ...(asn ? { asn } : {}), ...(holder ? { holder } : {}), sources: [...new Set(sources.map(({ kind }) => kind))] })),
		excluded: found.excluded.slice(0, 50),
		errors: found.errors.slice(0, 20),
	};
	if (!proven.length) {
		if (found.passiveDnsQuotaExhausted && attempt < MAX_ATTEMPTS) {
			await AbuseRepository.enqueueJob({
				jobType: "discover_origin_host",
				reportId: report.id,
				payload: { targetId: target.id.toString(), attempt: attempt + 1 },
				dedupeKey: `origin-discovery-retry:${target.id.toString()}`,
				nextAttemptAt: new Date((dependencies.now ?? (() => new Date()))().getTime() + QUOTA_RETRY_MS),
				...(params.jobId === undefined ? {} : { successorOf: params.jobId }),
			});
			return record("retry_later", summary);
		}
		return record("not_found", summary);
	}

	const hosts = new Map<string, NonNullable<OriginSweepProgress["servers"][number]["host"]>>();
	let censysUnavailable: string | undefined;
	for (const { candidate } of proven.slice(0, MAX_CENSYS_LOOKUPS)) {
		const lookup = await (dependencies.censys ?? ((ip: string, abort?: AbortSignal) => censysHost(ip, abort ? { signal: abort } : {})))(candidate.ip, signal);
		if (lookup.status === "unavailable") {
			censysUnavailable ??= lookup.reason;
			continue;
		}
		const { location, asName, services, names, observedAt } = lookup.host;
		hosts.set(candidate.ip, {
			...(location?.countryCode ? { countryCode: location.countryCode } : {}),
			...(location?.country ? { country: location.country } : {}),
			...(location?.city ? { city: location.city } : {}),
			...(asName ? { asName } : {}),
			services: services.map(({ port, protocol, software }) => ({ port, protocol, software })),
			names: names.filter((name) => name.length <= 253),
			observedAt,
		});
	}

	const [first] = proven;
	const resolved = await (dependencies.resolveIp ?? resolveIpTarget)({ normalizedTarget: first!.candidate.ip, targetType: "ip", observedUrls: target.observedUrls }, dependencies.resolver ?? {});
	const contact = resolved.routes.find((route) => route.routeType !== "manual_unroutable" && route.verifiedEmail);
	const servers = proven.map(({ candidate, proof }) => ({ ip: candidate.ip, ...(proof.certificate ? { certificate: proof.certificate } : {}), discovery: DISCOVERY_OF_SOURCE[candidate.sources[0]!.kind], proof: { scheme: proof.scheme, url: proof.url, requestedAt: proof.requestedAt, status: proof.status, responseSha256: proof.responseSha256, ...(proof.server ? { server: proof.server } : {}), matches: proof.matches.slice(0, 20) }, ...(hosts.has(candidate.ip) ? { host: hosts.get(candidate.ip)! } : {}) }));
	const result = { ...summary, servers: servers.map(({ ip, discovery, proof, host }) => ({ ip, discovery, matches: proof.matches.map(({ kind }) => kind), ...(host?.countryCode ? { countryCode: host.countryCode } : {}) })), ...(censysUnavailable ? { censysUnavailable } : {}) };
	if (!contact?.verifiedEmail) return record("no_contact", { ...result, resolverDisposition: resolved.disposition ?? null });

	const recipient = contact.verifiedEmail.toLowerCase();
	await completeOriginHostReport({
		report,
		source: {
			recipient,
			providerLabel: contact.providerDisplayName,
			discovery: { candidatesChecked: found.candidates.length, ...(censysUnavailable ? { censysUnavailable: censysUnavailable.slice(0, 300) } : {}) },
			...(proxy === "Cloudflare" ? {} : { proxy }),
			observedAt: new Date(first!.proof.requestedAt),
		},
		sourceTarget: target,
		originalDomain: domain,
		routeKey: `origin-host:${recipient}`,
		reportRoutes: routes,
		progress: {
			networks: provenNetworks(proven),
			offset: 0,
			servers,
			dnsHistory: found.dnsHistory,
			historicalResolutions: [],
			errors: found.errors.slice(0, 100),
		},
		sweepPlan: planOriginSweep([]),
		...(signal ? { signal } : {}),
	}, dependencies.report ?? {});
	return record("found", { ...result, recipient });
}

export async function discoverOriginHostJob(job: Pick<Job, "id" | "reportId" | "payload">, signal?: AbortSignal): Promise<void> {
	const attempt = Number(job.payload?.attempt ?? 1);
	await discoverOriginHost({
		reportId: parseJobBigInt(job.reportId?.toString(), "reportId"),
		targetId: parseJobBigInt(job.payload?.targetId, "payload.targetId"),
		attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1,
		jobId: job.id,
		...(signal ? { signal } : {}),
	});
}

/** Whether a check found the site up and every address it resolved to a proxy's: a server is hidden behind it. */
export function hiddenBehindProxy(check: { state: SiteCheck["state"]; hosting?: SiteCheck["hosting"] | undefined }): boolean {
	const addresses = check.hosting?.addresses ?? [];
	return !TAKEN_DOWN_STATES.includes(check.state) && addresses.length > 0 && addresses.every((address) => Boolean(cdnOfAsn(address.asn)));
}

/** Queue the target's discovery once in its lifetime, after a check found it behind a proxy. */
export async function scheduleOriginDiscovery(target: { reportId: bigint; targetId: bigint }, check: Parameters<typeof hiddenBehindProxy>[0]): Promise<void> {
	if (!hiddenBehindProxy(check)) return;
	await AbuseRepository.enqueueJobOnce({
		jobType: "discover_origin_host",
		reportId: target.reportId,
		payload: { targetId: target.targetId.toString() },
		dedupeKey: `origin-discovery:${target.targetId.toString()}`,
	});
}

/**
 * Queue a discovery for every reported domain whose latest check found it
 * behind a proxy: the backfill of sites reported before discovery existed,
 * and of any whose job was lost. Idempotent (one discovery per target).
 */
export async function ensureOriginDiscoveries(): Promise<number> {
	const db = await getDb();
	const rows = db.select({ targetId: siteChecks.targetId, reportId: siteChecks.reportId, normalizedTarget: abuseTargets.normalizedTarget, state: siteChecks.state, hosting: siteChecks.hosting })
		.from(siteChecks)
		.innerJoin(abuseTargets, and(eq(abuseTargets.id, siteChecks.targetId), inArray(abuseTargets.targetType, ["domain"])))
		.orderBy(siteChecks.targetId, desc(siteChecks.checkedAt))
		.all();
	let queued = 0;
	const seen = new Set<bigint>();
	for (const row of rows) {
		if (seen.has(row.targetId)) continue;
		seen.add(row.targetId);
		if (isProxyPlatformHost(row.normalizedTarget) || !hiddenBehindProxy(row)) continue;
		await scheduleOriginDiscovery(row, row);
		queued++;
	}
	return queued;
}
