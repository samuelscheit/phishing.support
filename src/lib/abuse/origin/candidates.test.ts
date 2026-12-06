import { describe, expect, test } from "bun:test";

import { campaignMembers, campaigns } from "../../campaign/schema";
import { getDb } from "../../db";
import { SubmissionsEntity } from "../../db/entities/submissions";
import { generateId } from "../../db/ids";
import { useTemporaryDatabase } from "../../db/test_helpers";
import { siteChecks } from "../../liveness/schema";
import type { PassiveDnsHistory } from "../../network/passive_dns";
import { validateAbuseReportRequest } from "../contracts";
import { AbuseRepository } from "../repository";
import { BYPASS_LABELS, MAX_CANDIDATES, originCandidates, spfMechanisms, type OriginCandidateDependencies } from "./candidates";

const history = (records: Array<{ host: string; ip: string; lastSeen: string }>, overrides: Partial<PassiveDnsHistory> = {}) => async (): Promise<PassiveDnsHistory> => ({
	hosts: ["login.kit-login.com", "kit-login.com", "www.kit-login.com"],
	sources: ["virustotal"],
	records: records.map((record) => ({ ...record, type: record.ip.includes(":") ? "AAAA" : "A", sources: ["virustotal"] })),
	errors: [],
	quotaExhausted: false,
	...overrides,
});

/** Networks by address: Cloudflare (AS13335), Qrator (AS200449), DDoS-Guard (AS57724), a host (AS64500), Google (AS15169). */
const NETWORKS: Record<string, number> = {
	"104.21.20.135": 13335,
	"2606:4700::6812:1487": 13335,
	"178.248.233.10": 200449,
	"185.178.208.1": 57724,
	"91.198.100.7": 64500,
	"91.198.100.8": 64500,
	"45.136.113.40": 64501,
	"45.136.113.41": 64501,
	"142.250.1.27": 15169,
};

function dependencies(overrides: OriginCandidateDependencies & { dns?: Record<string, string[]>; mx?: Record<string, string[]>; txt?: Record<string, string[]> } = {}) {
	const resolved: string[] = [];
	const deps: OriginCandidateDependencies = {
		passiveDns: history([]),
		resolve: async (host) => {
			resolved.push(host);
			return overrides.dns?.[host] ?? [];
		},
		resolveMx: async (host) => {
			const exchanges = overrides.mx?.[host];
			if (!exchanges) throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
			return exchanges.map((exchange, priority) => ({ exchange, priority }));
		},
		resolveTxt: async (host) => (overrides.txt?.[host] ?? []).map((record) => [record]),
		network: async (ip) => (NETWORKS[ip] ? { asns: [NETWORKS[ip]!], prefix: `${ip}/32`, holder: `AS${NETWORKS[ip]} holder` } : { asns: [] }),
		campaignAddresses: async () => [],
		...overrides,
	};
	return { deps, resolved };
}

describe("SPF mechanisms", () => {
	test("names single addresses, small networks expanded, and the a/mx hosts of the domain or another", () => {
		expect(spfMechanisms("v=spf1 ip4:91.198.100.7 ip4:45.136.113.40/31 ip6:2a01:4f8::5 a mx:mail.other.net a:web.kit-login.com/24 include:_spf.google.com -all", "kit-login.com")).toEqual({
			addresses: ["91.198.100.7", "45.136.113.40", "45.136.113.41", "2a01:4f8::5"],
			aHosts: ["kit-login.com", "web.kit-login.com"],
			mxHosts: ["mail.other.net"],
		});
	});

	test("a provider's whole range, an excluded host, a broken term and a record that is not SPF name nothing", () => {
		expect(spfMechanisms("v=spf1 ip4:35.190.247.0/24 ip6:2001:4860:4000::/36 -ip4:91.198.100.7 ip4:not-an-ip ip4: ~all", "kit-login.com")).toEqual({ addresses: [], aHosts: [], mxHosts: [] });
		expect(spfMechanisms("google-site-verification=abc ip4:91.198.100.7", "kit-login.com")).toEqual({ addresses: [], aHosts: [], mxHosts: [] });
		expect(spfMechanisms("v=spf10 ip4:91.198.100.7", "kit-login.com").addresses).toEqual([]);
		// Qualifiers other than fail still allow the host.
		expect(spfMechanisms("v=spf1 ~ip4:91.198.100.8 ?a", "kit-login.com")).toEqual({ addresses: ["91.198.100.8"], aHosts: ["kit-login.com"], mxHosts: [] });
	});
});

describe("origin candidates", () => {
	test("gathers passive DNS, names that skip the proxy, MX and SPF hosts, and campaign sites; a proxy's and private addresses are left out with why", async () => {
		const { deps, resolved } = dependencies({
			passiveDns: history([
				{ host: "login.kit-login.com", ip: "104.21.20.135", lastSeen: "2026-11-30T00:00:00.000Z" },
				{ host: "kit-login.com", ip: "91.198.100.7", lastSeen: "2026-11-01T00:00:00.000Z" },
				{ host: "www.kit-login.com", ip: "2606:4700:0:0:0:0:6812:1487", lastSeen: "2026-10-01T00:00:00.000Z" },
			]),
			dns: {
				"mail.kit-login.com": ["91.198.100.7"],
				"direct.kit-login.com": ["178.248.233.10"],
				"cpanel.kit-login.com": ["10.0.0.5"],
				"mx1.kit-login.com": ["45.136.113.40"],
				"aspmx.l.google.com": ["142.250.1.27"],
				"kit-login.com": ["104.21.20.135"],
			},
			mx: { "kit-login.com": ["mx1.kit-login.com", "aspmx.l.google.com"] },
			txt: { "kit-login.com": ["v=spf1 a mx ip4:45.136.113.41 ip4:185.178.208.1 -all"] },
			campaignAddresses: async () => [{ ip: "91.198.100.8", site: "kit-two.com", reportId: 42n }],
		});
		const found = await originCandidates({ domain: "login.kit-login.com", reportId: 1n }, deps);
		for (const label of BYPASS_LABELS) expect(resolved).toContain(`${label}.kit-login.com`);
		expect(found.candidates).toEqual([
			{ ip: "91.198.100.7", asn: 64500, holder: "AS64500 holder", prefix: "91.198.100.7/32", sources: [
				{ kind: "passive_dns", host: "kit-login.com", lastSeen: "2026-11-01T00:00:00.000Z" },
				{ kind: "dns_name", host: "mail.kit-login.com", via: "bypass_name" },
			] },
			{ ip: "45.136.113.41", asn: 64501, holder: "AS64501 holder", prefix: "45.136.113.41/32", sources: [{ kind: "dns_name", host: "kit-login.com", via: "spf" }] },
			{ ip: "45.136.113.40", asn: 64501, holder: "AS64501 holder", prefix: "45.136.113.40/32", sources: [{ kind: "dns_name", host: "mx1.kit-login.com", via: "mx" }] },
			// Google's mail exchanger is not a proxy: it is checked, and its answer will not match.
			{ ip: "142.250.1.27", asn: 15169, holder: "AS15169 holder", prefix: "142.250.1.27/32", sources: [{ kind: "dns_name", host: "aspmx.l.google.com", via: "mx" }] },
			{ ip: "91.198.100.8", asn: 64500, holder: "AS64500 holder", prefix: "91.198.100.8/32", sources: [{ kind: "campaign_site", site: "kit-two.com", reportId: "42" }] },
		]);
		expect(found.excluded).toEqual(expect.arrayContaining([
			{ ip: "10.0.0.5", reason: "not a public address" },
			{ ip: "104.21.20.135", reason: "an address of Cloudflare, a proxy" },
			// The same address written two ways is one.
			{ ip: "2606:4700::6812:1487", reason: "an address of Cloudflare, a proxy" },
			{ ip: "178.248.233.10", reason: "an address of Qrator, a proxy" },
			{ ip: "185.178.208.1", reason: "an address of DDoS-Guard, a proxy" },
		]));
		expect(found.excluded).toHaveLength(5);
		expect(found.dnsHistory).toEqual({ hosts: ["login.kit-login.com", "kit-login.com", "www.kit-login.com"], sources: ["virustotal"], recordsFound: 3 });
		expect(found.passiveDnsQuotaExhausted).toBeFalse();
	});

	test("failing sources leave the others: passive DNS out of quota, a campaign lookup error, a network lookup error", async () => {
		const { deps } = dependencies({
			passiveDns: history([], { errors: ["passive DNS virustotal for kit-login.com: quota exhausted (HTTP 429)"], quotaExhausted: true }),
			dns: { "mail.kit-login.com": ["91.198.100.7", "45.136.113.99"] },
			campaignAddresses: async () => {
				throw new Error("database is locked");
			},
			network: async (ip) => {
				if (ip === "45.136.113.99") throw new Error("RIPEstat timed out");
				return { asns: [NETWORKS[ip]!] };
			},
		});
		const found = await originCandidates({ domain: "kit-login.com", reportId: 1n }, deps);
		expect(found.passiveDnsQuotaExhausted).toBeTrue();
		// An address whose network is unknown is still a candidate: only a known proxy is left out.
		expect(found.candidates.map(({ ip }) => ip)).toEqual(["91.198.100.7", "45.136.113.99"]);
		expect(found.errors).toEqual([
			"passive DNS virustotal for kit-login.com: quota exhausted (HTTP 429)",
			"campaign sites: database is locked",
			"network of 45.136.113.99: RIPEstat timed out",
		]);
	});

	test("at most MAX_CANDIDATES are checked; the rest are listed as over the limit", async () => {
		const many = Array.from({ length: MAX_CANDIDATES * 3 }, (_, index) => `198.18.${Math.floor(index / 250)}.${(index % 250) + 1}`);
		const { deps } = dependencies({
			passiveDns: history(many.map((ip) => ({ host: "kit-login.com", ip, lastSeen: "2026-11-01T00:00:00.000Z" }))),
			network: async () => ({ asns: [64500] }),
		});
		// 198.18.0.0/15 is benchmarking space, not public: use public test addresses instead.
		const publicMany = many.map((ip) => ip.replace("198.18.", "45.13."));
		const found = await originCandidates({ domain: "kit-login.com", reportId: 1n }, { ...deps, passiveDns: history(publicMany.map((ip) => ({ host: "kit-login.com", ip, lastSeen: "2026-11-01T00:00:00.000Z" }))) });
		expect(found.candidates).toHaveLength(MAX_CANDIDATES);
		expect(found.excluded.filter(({ reason }) => reason.startsWith("over the limit"))).toHaveLength(MAX_CANDIDATES * 2);
	});

	describe("campaign sites", () => {
		useTemporaryDatabase();

		test("other members' sites last found online on their own server are candidates; proxied, down and unrelated sites are not", async () => {
			const db = await getDb();
			const site = async (domain: string) => {
				const submissionId = await SubmissionsEntity.create({ kind: "website", dedupeKey: `website-${domain}`, status: "reported", data: { kind: "website", website: { url: `https://${domain}/` } } });
				const request = await validateAbuseReportRequest({ targets: [domain], allegationCategory: "phishing", description: "Kit.", observedUrls: [{ target: domain, urls: [`https://${domain}/`] }] });
				const { reportId } = await AbuseRepository.createReport({ request, reporter: {}, submissionId });
				const [target] = await AbuseRepository.listTargets(reportId);
				return { submissionId, reportId, targetId: target!.id, url: `https://${domain}/` };
			};
			const check = (member: Awaited<ReturnType<typeof site>>, state: "online" | "domain_gone", addresses: Array<{ ip: string; asn?: number; cdn?: string }>, at: string) => db.insert(siteChecks).values({
				id: generateId(), reportId: member.reportId, targetId: member.targetId, url: member.url, state, resolvedAddresses: addresses.map(({ ip }) => ip),
				hosting: { addresses }, domainStatuses: [], checkedAt: new Date(at),
			}).run();
			const [reported, direct, proxied, down, stranger] = await Promise.all(["kit-login.com", "kit-two.com", "kit-three.com", "kit-four.com", "unrelated.com"].map(site));
			const campaign = generateId();
			const other = generateId();
			db.insert(campaigns).values([{ id: campaign }, { id: other }]).run();
			db.insert(campaignMembers).values([reported!, direct!, proxied!, down!].map(({ submissionId, reportId }) => ({ submissionId, reportId, campaignId: campaign }))).run();
			db.insert(campaignMembers).values({ submissionId: stranger!.submissionId, reportId: stranger!.reportId, campaignId: other }).run();
			// The direct site moved: only its latest check counts.
			check(direct!, "online", [{ ip: "91.198.100.1", asn: 64500 }], "2026-11-01T00:00:00Z");
			check(direct!, "online", [{ ip: "91.198.100.7", asn: 64500 }], "2026-11-20T00:00:00Z");
			check(proxied!, "online", [{ ip: "104.21.20.135", asn: 13335, cdn: "Cloudflare" }], "2026-11-20T00:00:00Z");
			check(down!, "domain_gone", [{ ip: "91.198.100.9", asn: 64500 }], "2026-11-20T00:00:00Z");
			check(stranger!, "online", [{ ip: "45.136.113.50", asn: 64501 }], "2026-11-20T00:00:00Z");

			const { campaignAddresses: _, ...deps } = dependencies().deps;
			const found = await originCandidates({ domain: "kit-login.com", reportId: reported!.reportId }, deps);
			expect(found.candidates.map(({ ip, sources }) => ({ ip, sources }))).toEqual([
				{ ip: "91.198.100.7", sources: [{ kind: "campaign_site", site: "kit-two.com", reportId: direct!.reportId.toString() }] },
			]);
		});
	});
});
