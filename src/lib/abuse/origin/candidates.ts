import dns from "node:dns/promises";

import { and, eq, inArray, ne } from "drizzle-orm";
import ipaddr from "ipaddr.js";

import { campaignMembers } from "../../campaign/schema";
import { getDb } from "../../db";
import { siteChecks } from "../../liveness/schema";
import { cdnOfAsn } from "../../network/cdn";
import { resolveHostAddresses } from "../../network/host_addresses";
import { passiveDnsHistory, type PassiveDnsHistory } from "../../network/passive_dns";
import { asHolder, ipNetwork } from "../../network/ripestat";
import { errorSummary } from "../../util/error_text";
import { isPublicIp, normalizeDomain, registrableDomain } from "../security/security";
import { mapConcurrent } from "./concurrency";

/**
 * Names next to a site that often skip its proxy: mail and control-panel
 * hosts point straight at the server because a web proxy cannot carry their
 * protocols, and `direct.`/`origin.` are set up for exactly that.
 */
export const BYPASS_LABELS = ["mail", "webmail", "smtp", "imap", "pop", "ftp", "cpanel", "whm", "webdisk", "direct", "direct-connect", "origin", "server", "host", "panel", "admin", "dev"] as const;

/** Candidates checked per site at most: each costs a few requests. */
export const MAX_CANDIDATES = 32;
/** SPF networks expanded at most this large (a /29); a provider's whole range is no server of the site's. */
const MAX_SPF_NETWORK_ADDRESSES = 8;
const MAX_MX_HOSTS = 6;
const MAX_CAMPAIGN_ADDRESSES = 8;

/** Why an address became a candidate for a site's origin. */
type OriginCandidateSource =
	| { kind: "passive_dns"; host: string; lastSeen: string }
	| { kind: "dns_name"; host: string; via: "bypass_name" | "mx" | "spf" }
	| { kind: "campaign_site"; site: string; reportId: string };

export type OriginCandidate = {
	ip: string;
	sources: OriginCandidateSource[];
	asn?: number;
	holder?: string;
	prefix?: string;
};

export type OriginCandidates = {
	candidates: OriginCandidate[];
	/** Addresses found but not checked, and why: a proxy's own, not public, over the limit. */
	excluded: Array<{ ip: string; reason: string }>;
	errors: string[];
	/** Passive DNS was out of quota: a later run may find more. */
	passiveDnsQuotaExhausted: boolean;
	/** What passive DNS was asked and how many public addresses it knew. */
	dnsHistory: { hosts: string[]; sources: PassiveDnsHistory["sources"]; recordsFound: number };
};

export type OriginCandidateDependencies = {
	passiveDns?: (domain: string, options: { signal?: AbortSignal }) => Promise<PassiveDnsHistory>;
	resolve?: (host: string) => Promise<string[]>;
	resolveMx?: (host: string) => Promise<Array<{ exchange: string; priority: number }>>;
	resolveTxt?: (host: string) => Promise<string[][]>;
	network?: (ip: string) => Promise<{ asns: number[]; prefix?: string; holder?: string }>;
	campaignAddresses?: (reportId: bigint) => Promise<Array<{ ip: string; site: string; reportId: bigint }>>;
};

const canonical = (ip: string) => ipaddr.process(ip).toString();

/** The addresses an SPF record names directly: `ip4`/`ip6` (small networks only), `a` and `mx`, of `domain` or another host. */
export function spfMechanisms(record: string, domain: string): { addresses: string[]; aHosts: string[]; mxHosts: string[] } {
	const addresses: string[] = [];
	const aHosts: string[] = [];
	const mxHosts: string[] = [];
	if (!/^v=spf1(\s|$)/i.test(record.trim())) return { addresses, aHosts, mxHosts };
	for (const term of record.trim().split(/\s+/).slice(1)) {
		const mechanism = term.replace(/^[+~?]/, "");
		if (term.startsWith("-")) continue;
		const [name, value] = [mechanism.split(/[:/]/)[0]!.toLowerCase(), mechanism.includes(":") ? mechanism.slice(mechanism.indexOf(":") + 1) : undefined];
		if (name === "ip4" || name === "ip6") {
			if (!value) continue;
			try {
				if (!value.includes("/")) {
					if (ipaddr.isValid(value)) addresses.push(canonical(value));
					continue;
				}
				const [network, bits] = ipaddr.parseCIDR(value);
				const size = 2 ** ((network.kind() === "ipv4" ? 32 : 128) - bits);
				if (size > MAX_SPF_NETWORK_ADDRESSES) continue;
				if (network.kind() === "ipv4") {
					const start = (network as ipaddr.IPv4).toByteArray().reduce((sum, byte) => sum * 256 + byte, 0);
					for (let offset = 0; offset < size; offset++) {
						const value = start - (start % size) + offset;
						addresses.push([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join("."));
					}
				} else if (size === 1) addresses.push(network.toString());
			} catch {
				continue;
			}
		} else if (name === "a" || name === "mx") {
			const host = normalizeDomain(value?.split("/")[0] ?? domain);
			if (host) (name === "a" ? aHosts : mxHosts).push(host);
		}
	}
	return { addresses, aHosts, mxHosts };
}

/**
 * The addresses other sites of the same campaign were last found served from
 * by their own server (not a proxy): one operator often puts every site of a
 * kit on the same machine.
 */
async function campaignSiteAddresses(reportId: bigint): Promise<Array<{ ip: string; site: string; reportId: bigint }>> {
	const db = await getDb();
	const campaignIds = db.select({ id: campaignMembers.campaignId }).from(campaignMembers).where(eq(campaignMembers.reportId, reportId)).all().map(({ id }) => id);
	if (!campaignIds.length) return [];
	const reportIds = [...new Set(db.select({ reportId: campaignMembers.reportId }).from(campaignMembers)
		.where(and(inArray(campaignMembers.campaignId, campaignIds), ne(campaignMembers.reportId, reportId))).all().map((row) => row.reportId))];
	if (!reportIds.length) return [];
	const checks = db.select().from(siteChecks).where(inArray(siteChecks.reportId, reportIds)).all();
	const latest = new Map<bigint, (typeof checks)[number]>();
	for (const check of checks) if (!latest.has(check.targetId) || latest.get(check.targetId)!.checkedAt < check.checkedAt) latest.set(check.targetId, check);
	const found: Array<{ ip: string; site: string; reportId: bigint }> = [];
	for (const check of [...latest.values()].sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime())) {
		if (check.state !== "online") continue;
		let site: string;
		try {
			site = new URL(check.url).hostname;
		} catch {
			continue;
		}
		for (const address of check.hosting?.addresses ?? []) {
			if (address.cdn || cdnOfAsn(address.asn)) continue;
			found.push({ ip: address.ip, site, reportId: check.reportId });
		}
	}
	return found;
}

async function ripeStatNetwork(ip: string): Promise<{ asns: number[]; prefix?: string; holder?: string }> {
	const network = await ipNetwork(ip);
	const holder = network.asns[0] === undefined ? undefined : await asHolder(network.asns[0]).catch(() => undefined);
	return { ...network, ...(holder ? { holder } : {}) };
}

/**
 * Addresses that may be a proxied site's own server, from free sources:
 *
 * 1. passive DNS: where the site's names resolved before (VirusTotal), most
 *    recent first;
 * 2. the current DNS of names next to the site that often skip the proxy
 *    (`BYPASS_LABELS`), its mail exchangers, and the hosts its SPF record
 *    allows to send its mail;
 * 3. where other sites of the same campaign are served from directly.
 *
 * A proxy's own addresses (any network `cdnOfAsn` names) and non-public ones
 * are left out with why. Each candidate still has to prove itself
 * (`proveOrigin`); being named here proves nothing.
 */
export async function originCandidates(params: { domain: string; reportId: bigint; signal?: AbortSignal }, dependencies: OriginCandidateDependencies = {}): Promise<OriginCandidates> {
	const { domain, signal } = params;
	const site = registrableDomain(domain) ?? domain;
	const errors: string[] = [];
	const found = new Map<string, OriginCandidateSource[]>();
	const add = (ip: string, source: OriginCandidateSource) => {
		if (!ipaddr.isValid(ip)) return;
		const key = canonical(ip);
		found.set(key, [...found.get(key) ?? [], source]);
	};
	const resolve = dependencies.resolve ?? ((host: string) => resolveHostAddresses(host, signal ? { signal } : {}));
	const resolveMx = dependencies.resolveMx ?? ((host: string) => dns.resolveMx(host));
	const resolveTxt = dependencies.resolveTxt ?? ((host: string) => dns.resolveTxt(host));

	let history: PassiveDnsHistory = { hosts: [], sources: [], records: [], errors: [], quotaExhausted: false };
	try {
		history = await (dependencies.passiveDns ?? passiveDnsHistory)(domain, signal ? { signal } : {});
	} catch (error) {
		signal?.throwIfAborted();
		errors.push(`passive DNS: ${errorSummary(error)}`);
	}
	errors.push(...history.errors);
	for (const record of history.records) add(record.ip, { kind: "passive_dns", host: record.host, lastSeen: record.lastSeen });

	const nameAddresses = async (host: string, via: "bypass_name" | "mx" | "spf") => {
		for (const ip of await resolve(host).catch(() => [])) add(ip, { kind: "dns_name", host, via });
	};
	await mapConcurrent(BYPASS_LABELS.map((label) => `${label}.${site}`), 6, (host) => nameAddresses(host, "bypass_name"));
	const mxHosts = new Set<string>();
	const [mx, txt] = await Promise.allSettled([resolveMx(site), resolveTxt(site)]);
	if (mx.status === "fulfilled") for (const record of mx.value) {
		const host = normalizeDomain(record.exchange);
		if (host) mxHosts.add(host);
	}
	if (txt.status === "fulfilled") {
		for (const record of txt.value.map((chunks) => chunks.join(""))) {
			const spf = spfMechanisms(record, site);
			for (const ip of spf.addresses) add(ip, { kind: "dns_name", host: site, via: "spf" });
			await Promise.all(spf.aHosts.map((host) => nameAddresses(host, "spf")));
			for (const host of spf.mxHosts) {
				const exchanges = host === site && mx.status === "fulfilled" ? mx.value : await resolveMx(host).catch(() => []);
				for (const record of exchanges) {
					const exchange = normalizeDomain(record.exchange);
					if (exchange) mxHosts.add(exchange);
				}
			}
		}
	}
	await Promise.all([...mxHosts].slice(0, MAX_MX_HOSTS).map((host) => nameAddresses(host, "mx")));

	try {
		const campaign = await (dependencies.campaignAddresses ?? campaignSiteAddresses)(params.reportId);
		for (const { ip, site: other, reportId } of campaign.slice(0, MAX_CAMPAIGN_ADDRESSES)) add(ip, { kind: "campaign_site", site: other, reportId: reportId.toString() });
	} catch (error) {
		errors.push(`campaign sites: ${errorSummary(error)}`);
	}
	signal?.throwIfAborted();

	const excluded: OriginCandidates["excluded"] = [];
	const publicAddresses = [...found.keys()].filter((ip) => {
		if (isPublicIp(ip)) return true;
		excluded.push({ ip, reason: "not a public address" });
		return false;
	});
	// Each address costs a network lookup; past twice the limit, the proxy's own would not leave room for more.
	for (const ip of publicAddresses.splice(MAX_CANDIDATES * 2)) excluded.push({ ip, reason: `over the limit of ${MAX_CANDIDATES} candidates` });
	const network = dependencies.network ?? ripeStatNetwork;
	const attributed = await mapConcurrent(publicAddresses, 4, async (ip) => {
		try {
			return { ip, ...(await network(ip)) };
		} catch (error) {
			errors.push(`network of ${ip}: ${errorSummary(error)}`);
			return { ip, asns: [] as number[] };
		}
	});
	const candidates: OriginCandidate[] = [];
	for (const { ip, asns, prefix, holder } of attributed) {
		const proxy = asns.map(cdnOfAsn).find(Boolean);
		if (proxy) {
			excluded.push({ ip, reason: `an address of ${proxy}, a proxy` });
			continue;
		}
		if (candidates.length >= MAX_CANDIDATES) {
			excluded.push({ ip, reason: `over the limit of ${MAX_CANDIDATES} candidates` });
			continue;
		}
		candidates.push({ ip, sources: found.get(ip)!, ...(asns[0] ? { asn: asns[0] } : {}), ...(holder ? { holder } : {}), ...(prefix ? { prefix } : {}) });
	}
	return {
		candidates,
		excluded,
		errors: errors.slice(0, 100),
		passiveDnsQuotaExhausted: history.quotaExhausted,
		dnsHistory: { hosts: history.hosts.slice(0, 8), sources: history.sources, recordsFound: history.records.length },
	};
}
