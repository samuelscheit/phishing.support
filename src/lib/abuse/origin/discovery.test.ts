import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import type { ContentReference } from "../../liveness/content";
import { siteChecks } from "../../liveness/schema";
import type { AddressRequest } from "../../network/at_address";
import type { CensysLookup } from "../../network/censys";
import type { PassiveDnsHistory } from "../../network/passive_dns";
import { routeInfrastructure } from "../../referral/infrastructure";
import { sha256Hex } from "../../util/hash";
import { htmlFingerprints } from "../../website/page_fingerprint";
import { validateAbuseReportRequest } from "../contracts";
import { abuseEmailCaseUrl, createAbuseEmailDraft, readVerifiedEmailDraft, verifiedEmailProviderPayload } from "../mail/draft";
import { serviceIdentity } from "../../network/service_identity";
import { AbuseRepository } from "../repository";
import { abuseReports, jobs } from "../schema";
import { discoverOriginHost, ensureOriginDiscoveries, hiddenBehindProxy, isProxyPlatformHost, ORIGIN_DISCOVERY_EVENT, scheduleOriginDiscovery, type OriginDiscoveryDependencies } from "./discovery";
import { readOriginHostSnapshot } from "./snapshot";

const DOMAIN = "secure-dialogpay.com";
const ORIGIN = "91.198.100.7";
const DECOY = "45.136.113.9";
const page = (words = "Sign in to DialogPay to confirm your card") => `<!doctype html><html><head><title>DialogPay</title></head><body>${Array.from({ length: 40 }, (_, index) => `<div class="row"><label>${words} ${index} on ${DOMAIN}</label><input name="f${index}"></div>`).join("")}</body></html>`;
const reference: ContentReference = { served: [htmlFingerprints(page(), `https://${DOMAIN}/login`)], rendered: [], kitFiles: [], payloads: [] };
const certificate = { names: [DOMAIN], notBefore: "2026-11-01T00:00:00.000Z", notAfter: "2027-01-30T00:00:00.000Z", issuer: "C=US, O=Google Trust Services, CN=WE1", fingerprint256: "AB:CD" };

const history = (ips: string[], quotaExhausted = false) => async (): Promise<PassiveDnsHistory> => ({
	hosts: [DOMAIN, `www.${DOMAIN}`],
	sources: ["virustotal"],
	records: ips.map((ip) => ({ host: DOMAIN, ip, type: "A" as const, lastSeen: "2026-11-20T00:00:00.000Z", sources: ["virustotal" as const] })),
	errors: quotaExhausted ? [`passive DNS virustotal for ${DOMAIN}: quota exhausted (HTTP 429)`] : [],
	quotaExhausted,
});

const NL_SERVER: CensysLookup = {
	status: "found",
	host: { ip: ORIGIN, location: { countryCode: "NL", country: "Netherlands", city: "Amsterdam" }, asn: 64500, asName: "EXAMPLE-AS - Example Hosting B.V.", services: [{ port: 443, protocol: "HTTP", transport: "tcp", software: ["nginx"] }], names: ["other-kit.com"], observedAt: "2026-12-06T10:00:00.000Z" },
};

type Scenario = {
	ips?: string[];
	quotaExhausted?: boolean;
	/** What each address serves for the site, by scheme. */
	serves?: Record<string, Partial<Record<"https" | "http", { body: string; headers?: Record<string, string> }>>>;
	censys?: CensysLookup;
	contact?: boolean;
	proxy?: string | undefined;
};

/** The world one discovery runs in; it records every outside call it was asked to make. */
function world(scenario: Scenario = {}) {
	const calls: string[] = [];
	const serves = scenario.serves ?? { [ORIGIN]: { https: { body: page() } } };
	const dependencies: OriginDiscoveryDependencies = {
		currentProxy: async (domain) => {
			calls.push(`proxy ${domain}`);
			return "proxy" in scenario ? scenario.proxy : "Cloudflare";
		},
		reference: async () => reference,
		candidates: {
			passiveDns: history(scenario.ips ?? [ORIGIN, DECOY, "104.21.20.135"], scenario.quotaExhausted),
			resolve: async () => [],
			resolveMx: async () => [],
			resolveTxt: async () => [],
			network: async (ip) => ({ asns: [ip === "104.21.20.135" ? 13335 : ip === ORIGIN ? 64500 : 64501], prefix: ip === ORIGIN ? "91.198.100.0/24" : `${ip}/32`, holder: ip === ORIGIN ? "EXAMPLE-AS - Example Hosting B.V., NL" : "OTHER" }),
			campaignAddresses: async () => [],
		},
		proof: {
			request: async (request: AddressRequest) => {
				calls.push(`request ${request.scheme}://${request.ip}${request.path} Host=${request.host}`);
				const answer = serves[request.ip]?.[request.scheme];
				return answer ? { status: 200, headers: new Headers({ server: "nginx", ...answer.headers }), body: Buffer.from(answer.body) } : undefined;
			},
			probe: async (ip) => (ip === ORIGIN ? certificate : undefined),
		},
		censys: async (ip) => {
			calls.push(`censys ${ip}`);
			return scenario.censys ?? NL_SERVER;
		},
		resolveIp: async (target) => {
			calls.push(`resolve ${target.normalizedTarget}`);
			return scenario.contact === false
				? { status: "no_route", disposition: "no_verified_abuse_contact", resolverSnapshot: {}, routes: [] }
				: { status: "resolved", resolverSnapshot: {}, routes: [{ routeKey: "email:abuse@example-hosting.net", providerRegistryKey: "email:example-hosting.net", providerDisplayName: "Example Hosting B.V.", routeType: "email", verifiedEmail: "abuse@example-hosting.net", resolverProvenance: {}, resolutionSnapshot: {}, status: "verified" }] };
		},
		report: {
			kitFacts: async () => ({ abuse: "credential_theft", collects: ["payment card details"], exfiltrationProbed: false, exfiltrationTargets: [] }),
			registeredAt: async () => undefined,
			discoverSiblings: async () => ({ fingerprints: [], candidateCount: 0, confirmed: [], errors: [] }),
		},
		now: () => new Date("2026-12-06T12:00:00.000Z"),
	};
	return { calls, dependencies };
}

async function reportedSite(domain = DOMAIN) {
	const submissionId = await SubmissionsEntity.create({ kind: "website", dedupeKey: `website-${domain}`, status: "reported", data: { kind: "website", website: { url: `https://${domain}/login` } } });
	const request = await validateAbuseReportRequest({ targets: [domain], allegationCategory: "phishing", description: "The page asks for card details.", observedUrls: [{ target: domain, urls: [`https://${domain}/login`] }] });
	const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId });
	const [target] = await AbuseRepository.listTargets(reportId);
	await AbuseRepository.upsertResolvedRoute(target!.id, { routeKey: "provider:cloudflare", providerRegistryKey: "cloudflare", providerDisplayName: "Cloudflare Abuse", routeType: "provider_submission", resolverProvenance: {}, resolutionSnapshot: {}, status: "verified" });
	return { reportId, targetId: target!.id, target: target! };
}

const discoveryEvents = async (reportId: bigint) => (await AbuseRepository.listEvents(reportId)).filter((event) => event.eventType === ORIGIN_DISCOVERY_EVENT).map((event) => event.data as Record<string, unknown>);

describe("origin discovery", () => {
	useTemporaryDatabase();

	test("a proven server becomes the host's report with the proof, Censys' location and the dossier's server country; once", async () => {
		const site = await reportedSite();
		const { calls, dependencies } = world();
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("found");

		// The proxy's own address is never asked; the decoy is asked and serves nothing.
		expect(calls.filter((call) => call.startsWith("request")).some((call) => call.includes("104.21.20.135"))).toBeFalse();
		expect(calls).toContain(`request https://${ORIGIN}/login Host=${DOMAIN}`);
		expect(calls).toContain(`request http://${DECOY}/login Host=${DOMAIN}`);
		expect(calls.filter((call) => call.startsWith("censys"))).toEqual([`censys ${ORIGIN}`]);
		expect(calls).toContain(`resolve ${ORIGIN}`);

		const routes = await AbuseRepository.listRoutes(site.reportId);
		const route = routes.find(({ routeKey }) => routeKey === "origin-host:abuse@example-hosting.net")!;
		expect(route).toMatchObject({ providerRegistryKey: "origin-host-email", routeType: "email", verifiedEmail: "abuse@example-hosting.net", resolverProvenance: { source: "origin_discovery" } });
		const snapshot = readOriginHostSnapshot(route.resolutionSnapshot)!;
		expect(snapshot.sourceMessageId).toBeUndefined();
		expect(snapshot.proxy).toBeUndefined();
		expect(snapshot.discovery).toEqual({ candidatesChecked: 2 });
		expect(snapshot.providerLabel).toBe("Example Hosting B.V.");
		expect(snapshot.networks).toEqual([{ asn: 64500, holder: "EXAMPLE-AS - Example Hosting B.V., NL", prefixes: ["91.198.100.0/24"], discoverySources: ["origin_discovery"] }]);
		expect(snapshot.servers).toEqual([{
			ip: ORIGIN,
			asn: 64500,
			prefix: "91.198.100.0/24",
			certificate,
			discovery: "dns_history",
			proof: { scheme: "https", url: `https://${DOMAIN}/login`, requestedAt: expect.any(String), status: 200, responseSha256: sha256Hex(page()), server: "nginx", matches: [{ kind: "page_body", sha256: expect.any(String), url: `https://${DOMAIN}/login` }, { kind: "page_structure", sha256: expect.any(String), url: `https://${DOMAIN}/login` }] },
			host: { countryCode: "NL", country: "Netherlands", city: "Amsterdam", asName: "EXAMPLE-AS - Example Hosting B.V.", services: [{ port: 443, protocol: "HTTP", software: ["nginx"] }], names: ["other-kit.com"], observedAt: "2026-12-06T10:00:00.000Z" },
		}]);
		const originTarget = (await AbuseRepository.listTargets(site.reportId)).find(({ normalizedTarget }) => normalizedTarget === ORIGIN)!;
		expect(originTarget).toMatchObject({ targetType: "ip", observedUrls: [`https://${DOMAIN}/login`] });

		const [evidence] = await AbuseRepository.listRouteArtifacts(route.id, ["origin_host_evidence"]);
		const text = evidence!.blob.toString();
		expect(text).toStartWith(`Cloudflare origin-host evidence for ${DOMAIN}\nFound by us: 2 candidate addresses checked`);
		expect(text).toContain(`- ${ORIGIN} AS64500 91.198.100.0/24; found through the DNS history`);
		expect(text).toContain("  located: Amsterdam, Netherlands (Censys, 2026-12-06T10:00:00.000Z); EXAMPLE-AS - Example Hosting B.V.");
		expect(text).toContain(`  proof: GET https://${DOMAIN}/login pinned to ${ORIGIN} at `);
		expect(text).toContain(`  matches the case's captured page (SHA-256 `);
		expect(text).toContain(`  check: curl -sk --resolve ${DOMAIN}:443:${ORIGIN} https://${DOMAIN}/login`);
		expect(text).toContain(`  other names on it (Censys): other-kit.com`);

		const report = (await AbuseRepository.getReport(site.reportId))!;
		const draft = await createAbuseEmailDraft({ report, target: originTarget, route, recipient: "abuse@example-hosting.net", attachmentNames: ["origin-host-evidence.txt"], attachmentMimeTypes: ["text/plain"] });
		expect(draft.subject).toEndWith(`Phishing abuse: credential phishing kit on ${ORIGIN}`);
		expect(draft.body).toContain(`Server: ${ORIGIN} (91.198.100.0/24, AS64500)`);
		expect(draft.body).toContain(`- ${DOMAIN} (behind Cloudflare)`);
		expect(draft.body).toContain(`${DOMAIN} is behind Cloudflare, which hides its server. Asked directly for ${DOMAIN}/login on port 443, not through Cloudflare, ${ORIGIN} answered HTTP 200 with the phishing page we captured (same HTML, byte for byte apart from the domain name) and the page template we captured (same HTML structure).`);
		expect(draft.body).toContain(`It presents a certificate for the domain from Google Trust Services:`);
		expect(draft.body).toContain(`You can check this with: curl -sk --proto-default https --resolve ${DOMAIN}:443:${ORIGIN} ${DOMAIN}/login`);
		expect(draft.body).toContain("We found the server through the domain's DNS history (passive DNS).");
		expect(draft.body).not.toContain("Cloudflare processed");
		expect(draft.body).not.toContain("named abuse@");
		// The sender's own check: the mail links nothing but the case.
		expect(readVerifiedEmailDraft(verifiedEmailProviderPayload({ target: ORIGIN, observedUrls: originTarget.observedUrls, recipient: "abuse@example-hosting.net", email: draft }), { recipient: "abuse@example-hosting.net", description: report.description, target: ORIGIN, observedUrls: originTarget.observedUrls, allowedUrls: [serviceIdentity.url, abuseEmailCaseUrl(report.submissionId)!] })).toBeDefined();

		// The dossier: the host with its server address and the country Censys located it in.
		expect(routeInfrastructure(route)).toEqual({ role: "hosting", name: "Example Hosting B.V.", resources: [ORIGIN, "AS64500"], hosts: [DOMAIN], networkCountry: "NL", serverCountry: "NL", contact: "abuse@example-hosting.net",
			// Found behind the proxy by us, so the complaint says "Origin hinter Cloudflare".
			originProvenance: { method: "discovered", proxy: "Cloudflare", observedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) } });

		const [event] = await discoveryEvents(site.reportId);
		expect(event).toMatchObject({ outcome: "found", domain: DOMAIN, proxy: "Cloudflare", recipient: "abuse@example-hosting.net", servers: [{ ip: ORIGIN, discovery: "dns_history", matches: ["page_body", "page_structure"], countryCode: "NL" }] });
		expect(event!.excluded).toEqual([{ ip: "104.21.20.135", reason: "an address of Cloudflare, a proxy" }]);

		// Run again (a retried job, the backfill): the host is known, nothing is asked or reported twice.
		const again = world();
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, again.dependencies)).toBe("already_known");
		expect(again.calls).toEqual([]);
		expect((await AbuseRepository.listRoutes(site.reportId)).filter(({ routeKey }) => routeKey.startsWith("origin-host:"))).toHaveLength(1);
	});

	test("an origin behind Qrator reached over plain HTTP only: no certificate, port 80, the proxy named in the mail", async () => {
		const site = await reportedSite();
		const { dependencies } = world({ proxy: "Qrator", serves: { [ORIGIN]: { http: { body: page() } } }, censys: { status: "unavailable", reason: "Censys refused the lookup (HTTP 403)" } });
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("found");
		const route = (await AbuseRepository.listRoutes(site.reportId)).find(({ routeKey }) => routeKey.startsWith("origin-host:"))!;
		const snapshot = readOriginHostSnapshot(route.resolutionSnapshot)!;
		expect(snapshot.proxy).toBe("Qrator");
		expect(snapshot.discovery).toEqual({ candidatesChecked: 2, censysUnavailable: "Censys refused the lookup (HTTP 403)" });
		expect(snapshot.servers[0]!.certificate).toBeUndefined();
		expect(snapshot.servers[0]!.host).toBeUndefined();
		expect(snapshot.servers[0]!.proof!.scheme).toBe("http");
		const [evidence] = await AbuseRepository.listRouteArtifacts(route.id, ["origin_host_evidence"]);
		expect(evidence!.blob.toString()).toStartWith(`Qrator origin-host evidence for ${DOMAIN}`);
		expect(evidence!.blob.toString()).toContain("Censys: Censys refused the lookup (HTTP 403)");
		const originTarget = (await AbuseRepository.listTargets(site.reportId)).find(({ normalizedTarget }) => normalizedTarget === ORIGIN)!;
		const draft = await createAbuseEmailDraft({ report: (await AbuseRepository.getReport(site.reportId))!, target: originTarget, route, recipient: "abuse@example-hosting.net" });
		expect(draft.body).toContain(`- ${DOMAIN} (behind Qrator)`);
		expect(draft.body).toContain(`on port 80, not through Qrator, ${ORIGIN} answered HTTP 200`);
		expect(draft.body).toContain(`curl -sk --proto-default http --resolve ${DOMAIN}:80:${ORIGIN} ${DOMAIN}/login`);
		expect(draft.body).not.toContain("certificate");
		// Without Censys, the dossier locates the server itself (RIPEstat), from its address.
		const claim = routeInfrastructure(route)!;
		expect(claim.resources).toContain(ORIGIN);
		expect(claim.serverCountry).toBeUndefined();
	});

	test("content that does not match, an answer through the proxy, and a proxy's own address find nothing; nothing is reported", async () => {
		const site = await reportedSite();
		const { dependencies } = world({
			ips: [ORIGIN, DECOY],
			serves: {
				[ORIGIN]: { https: { body: page(), headers: { "cf-ray": "8f00aa-FRA" } } },
				[DECOY]: { https: { body: "<html><body>Welcome to nginx!</body></html>" }, http: { body: page().replace(/<div/g, "<section").replace(/div>/g, "section>") } },
			},
		});
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("not_found");
		expect((await AbuseRepository.listRoutes(site.reportId)).map(({ routeKey }) => routeKey)).toEqual(["provider:cloudflare"]);
		const [event] = await discoveryEvents(site.reportId);
		expect(event).toMatchObject({ outcome: "not_found", candidates: [{ ip: ORIGIN, sources: ["passive_dns"] }, { ip: DECOY, sources: ["passive_dns"] }] });
	});

	test("passive DNS out of quota with nothing proven runs again in 6 hours, three times at most", async () => {
		const site = await reportedSite();
		const { dependencies } = world({ ips: [], quotaExhausted: true });
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("retry_later");
		const queued = (await getDb()).select().from(jobs).where(and(eq(jobs.jobType, "discover_origin_host"), eq(jobs.status, "queued"))).all();
		expect(queued).toHaveLength(1);
		expect(queued[0]!.payload).toEqual({ targetId: site.targetId.toString(), attempt: 2 });
		expect(queued[0]!.nextAttemptAt.toISOString()).toBe("2026-12-06T18:00:00.000Z");
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId, attempt: 3 }, dependencies)).toBe("not_found");
	});

	test("sites with no server to find, or nothing to prove one with, ask nothing of anyone", async () => {
		const tunnel = await reportedSite("silver-river-glad-moon.trycloudflare.com");
		const { calls, dependencies } = world();
		expect(await discoverOriginHost({ reportId: tunnel.reportId, targetId: tunnel.targetId }, dependencies)).toBe("proxy_platform");
		expect(calls).toEqual([]);
		for (const host of ["a.trycloudflare.com", "kit.workers.dev", "kit.pages.dev", "pub-1.r2.dev", "roblox2365.github.io", "kit.vercel.app", "kit.weebly.com", "sites.google.com"]) expect(isProxyPlatformHost(host)).toBeTrue();
		for (const host of ["trycloudflare.com.evil.com", "github.io.evil.com", "evil-kit.com", "sub.evil-kit.com"]) expect(isProxyPlatformHost(host)).toBeFalse();

		const githubPages = await reportedSite("roblox2365.github.io");
		expect(await discoverOriginHost({ reportId: githubPages.reportId, targetId: githubPages.targetId }, dependencies)).toBe("proxy_platform");
		expect(calls).toEqual([]);

		const direct = await reportedSite("direct-kit.com");
		const notProxied = world({ proxy: undefined });
		expect(await discoverOriginHost({ reportId: direct.reportId, targetId: direct.targetId }, notProxied.dependencies)).toBe("not_proxied");
		expect(notProxied.calls).toEqual(["proxy direct-kit.com"]);

		// The case's own capture is the only proof; a case that captured nothing cannot prove a server.
		const uncaptured = await reportedSite("uncaptured-kit.com");
		const { reference: _, ...withCaseReference } = world().dependencies;
		const noReference = world();
		expect(await discoverOriginHost({ reportId: uncaptured.reportId, targetId: uncaptured.targetId }, { ...withCaseReference, currentProxy: noReference.dependencies.currentProxy })).toBe("no_reference");
		expect(noReference.calls).toEqual(["proxy uncaptured-kit.com"]);
		expect((await discoveryEvents(uncaptured.reportId))[0]).toMatchObject({ outcome: "no_reference", proxy: "Cloudflare" });
	});

	test("a proven server whose address names no abuse contact is recorded, not reported", async () => {
		const site = await reportedSite();
		const { dependencies } = world({ contact: false });
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("no_contact");
		expect((await AbuseRepository.listRoutes(site.reportId))).toHaveLength(1);
		expect((await discoveryEvents(site.reportId))[0]).toMatchObject({ outcome: "no_contact", resolverDisposition: "no_verified_abuse_contact", servers: [{ ip: ORIGIN }] });
	});

	test("a canceled report is left alone", async () => {
		const site = await reportedSite();
		(await getDb()).update(abuseReports).set({ status: "canceled" }).where(eq(abuseReports.id, site.reportId)).run();
		const { calls, dependencies } = world();
		expect(await discoverOriginHost({ reportId: site.reportId, targetId: site.targetId }, dependencies)).toBe("not_applicable");
		expect(calls).toEqual([]);
	});
});

describe("origin discovery scheduling", () => {
	useTemporaryDatabase();

	const cloudflare = { ip: "104.21.20.135", asn: 13335, cdn: "Cloudflare" };
	const qrator = { ip: "178.248.233.10", asn: 200449 };
	const own = { ip: ORIGIN, asn: 64500 };

	test("only a site up and served from a proxy's addresses alone hides a server", () => {
		expect(hiddenBehindProxy({ state: "online", hosting: { addresses: [cloudflare] } })).toBeTrue();
		expect(hiddenBehindProxy({ state: "redirected", hosting: { addresses: [qrator] } })).toBeTrue();
		expect(hiddenBehindProxy({ state: "online", hosting: { addresses: [cloudflare, own] } })).toBeFalse();
		expect(hiddenBehindProxy({ state: "online", hosting: { addresses: [own] } })).toBeFalse();
		// Google's front ends also host: not a proxy hiding someone else's server.
		expect(hiddenBehindProxy({ state: "online", hosting: { addresses: [{ ip: "142.250.1.1", asn: 15169, cdn: "Google" }] } })).toBeFalse();
		expect(hiddenBehindProxy({ state: "cdn_blocked", hosting: { addresses: [cloudflare] } })).toBeFalse();
		expect(hiddenBehindProxy({ state: "online", hosting: { addresses: [] } })).toBeFalse();
		expect(hiddenBehindProxy({ state: "online", hosting: null })).toBeFalse();
	});

	test("one discovery per target in its lifetime, from liveness checks and from the backfill of earlier reports", async () => {
		const db = await getDb();
		const behind = await reportedSite("behind-kit.com");
		const moved = await reportedSite("moved-kit.com");
		const platform = await reportedSite("roblox2365.github.io");
		const check = (site: Awaited<ReturnType<typeof reportedSite>>, addresses: Array<{ ip: string; asn?: number; cdn?: string }>, at: string) => db.insert(siteChecks).values({
			id: generateId(), reportId: site.reportId, targetId: site.targetId, url: `https://${site.target.normalizedTarget}/`, state: "online", resolvedAddresses: addresses.map(({ ip }) => ip), hosting: { addresses }, domainStatuses: [], checkedAt: new Date(at),
		}).run();
		check(behind, [cloudflare], "2026-12-01T00:00:00Z");
		// Behind Cloudflare once, on its own server since: its latest check decides.
		check(moved, [cloudflare], "2026-11-01T00:00:00Z");
		check(moved, [own], "2026-12-01T00:00:00Z");
		// Shared-platform tenant behind a CDN: no operator origin server to find.
		check(platform, [cloudflare], "2026-12-01T00:00:00Z");

		expect(await ensureOriginDiscoveries()).toBe(1);
		await scheduleOriginDiscovery(behind, { state: "online", hosting: { addresses: [cloudflare] } });
		expect(await ensureOriginDiscoveries()).toBe(1);
		const queued = db.select().from(jobs).where(eq(jobs.jobType, "discover_origin_host")).all();
		expect(queued.map(({ payload, dedupeKey }) => ({ payload, dedupeKey }))).toEqual([{ payload: { targetId: behind.targetId.toString() }, dedupeKey: `origin-discovery:${behind.targetId.toString()}` }]);
	});
});
