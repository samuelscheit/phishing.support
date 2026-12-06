import { z } from "zod";

import { passiveDnsSources } from "../../network/passive_dns";

/**
 * Fingerprints kept per capture: every script and stylesheet a page loaded
 * (up to 40) and the document of every hidden frame. Code is kept first. The
 * origin-host snapshot stores them and accepts exactly this many.
 */
export const MAX_KIT_FINGERPRINTS = 64;

const certificateSchema = z.object({
	names: z.array(z.string().max(253)).max(100),
	notBefore: z.string().max(64),
	notAfter: z.string().max(64),
	issuer: z.string().max(500),
	fingerprint256: z.string().max(128),
}).strict();

/**
 * How a verified origin server was found: the network-wide TLS sweep, an
 * address the domain resolved to before (passive DNS), the current address of
 * a name next to the site that skips its proxy (mail, SPF, `direct.`), or the
 * address another site of the same campaign is served from.
 */
const originDiscoveries = ["tls_sweep", "dns_history", "bypass_dns", "campaign_site"] as const;
export type OriginDiscovery = (typeof originDiscoveries)[number];

/** A request pinned to the server that got the case's captured content back (`proof.ts`). */
const originProofSchema = z.object({
	scheme: z.enum(["https", "http"]),
	url: z.string().url().max(4_096),
	requestedAt: z.string().datetime(),
	status: z.number().int(),
	responseSha256: z.string().regex(/^[a-f0-9]{64}$/),
	server: z.string().max(200).optional(),
	matches: z.array(z.object({
		kind: z.enum(["kit_file", "page_body", "page_structure", "payload"]),
		sha256: z.string().regex(/^[a-f0-9]{64}$/),
		url: z.string().max(4_096),
	}).strict()).min(1).max(20),
}).strict();

/** What Censys records of the server (`network/censys.ts`). */
const originHostRecordSchema = z.object({
	countryCode: z.string().regex(/^[A-Z]{2}$/).optional(),
	country: z.string().max(100).optional(),
	city: z.string().max(100).optional(),
	asName: z.string().max(200).optional(),
	services: z.array(z.object({ port: z.number().int(), protocol: z.string().max(40), software: z.array(z.string().max(80)).max(5) }).strict()).max(20),
	names: z.array(z.string().max(253)).max(20),
	observedAt: z.string().datetime(),
}).strict();

const originServerSchema = z.object({
	ip: z.string().max(64),
	asn: z.number().int().positive().optional(),
	prefix: z.string().max(64).optional(),
	/** What the server presented for the site over TLS; absent for one reached over plain HTTP only. */
	certificate: certificateSchema.optional(),
	discovery: z.enum(originDiscoveries),
	proof: originProofSchema.optional(),
	host: originHostRecordSchema.optional(),
}).strict();

/**
 * An address inside the host's networks that the domain (or its site) once
 * resolved to, but that did not serve the site when checked: unverified.
 */
const historicalResolutionSchema = z.object({
	host: z.string().max(253),
	ip: z.string().max(64),
	firstSeen: z.string().datetime().optional(),
	lastSeen: z.string().datetime(),
	sources: z.array(z.enum(passiveDnsSources)).min(1).max(passiveDnsSources.length),
	asn: z.number().int().positive(),
	prefix: z.string().max(64),
}).strict();

export const MAX_HISTORICAL_RESOLUTIONS = 32;

const dnsHistorySchema = z.object({
	/** The hosts passive DNS was asked about; none on snapshots from before it was. */
	hosts: z.array(z.string().max(253)).max(8),
	sources: z.array(z.enum(passiveDnsSources)).max(passiveDnsSources.length),
	/** Public addresses any source returned, inside the host's networks or not. */
	recordsFound: z.number().int().nonnegative(),
}).strict();

const originNetworkSchema = z.object({
	asn: z.number().int().positive(),
	holder: z.string().min(1).max(200),
	prefixes: z.array(z.string().max(64)).max(2_048),
	discoverySources: z.array(z.string().max(80)).max(10),
}).strict();

export const kitCollectedData = [
	"sign-in email or phone",
	"password",
	"one-time 2FA codes",
	"authenticator codes",
	"backup codes",
	"recovery email",
	"phone number",
	"payment card details",
	"identity details",
] as const;

export const originHostSnapshotSchema = z.object({
	kind: z.literal("cloudflare_origin_host"),
	version: z.literal(3),
	recipient: z.string().email().max(320),
	providerLabel: z.string().min(1).max(200),
	originalDomain: z.string().min(1).max(253),
	originalDomainRegisteredAt: z.string().datetime().optional(),
	/** The proxy in front of the site; Cloudflare when absent. */
	proxy: z.string().min(1).max(80).optional(),
	/** Cloudflare's reply that named the host; absent when we found the server ourselves (`discovery`). */
	sourceMessageId: z.string().regex(/^\d{1,20}$/).optional(),
	/** Set when no one named the host: we found its server among these candidate addresses. */
	discovery: z.object({
		candidatesChecked: z.number().int().nonnegative(),
		/** Why Censys could not describe the server, when it could not. */
		censysUnavailable: z.string().max(300).optional(),
	}).strict().optional(),
	cloudflareReportId: z.string().regex(/^[a-f0-9]{16}$/i).optional(),
	observedAt: z.string().datetime(),
	networks: z.array(originNetworkSchema).max(24),
	scan: z.object({
		addressesScanned: z.number().int().nonnegative(),
		totalAddresses: z.number().int().nonnegative(),
		truncated: z.boolean(),
		selectedPrefixes: z.array(z.object({ asn: z.number().int().positive(), prefix: z.string().max(64) }).strict()).max(65_536),
		completedAt: z.string().datetime(),
	}).strict(),
	servers: z.array(originServerSchema).max(16),
	dnsHistory: dnsHistorySchema,
	historicalResolutions: z.array(historicalResolutionSchema).max(MAX_HISTORICAL_RESOLUTIONS),
	kit: z.object({
		/** What the confirmed site does to its visitors. */
		abuse: z.enum(["credential_theft", "payment_fraud", "malware"]).optional(),
		evidenceQuote: z.string().max(300).optional(),
		collects: z.array(z.enum(kitCollectedData)).max(kitCollectedData.length),
		exfiltrationProbed: z.boolean(),
		exfiltrationTargets: z.array(z.string().max(300)).max(20),
	}).strict(),
	fingerprints: z.array(z.object({
		sha256: z.string().regex(/^[a-f0-9]{64}$/),
		kind: z.enum(["script", "stylesheet", "hidden_frame"]),
		url: z.string().url().max(4_096),
		size: z.number().int().positive(),
	}).strict()).max(MAX_KIT_FINGERPRINTS),
	siblingCandidateCount: z.number().int().nonnegative().max(100),
	siblings: z.array(z.object({
		domain: z.string().max(253),
		url: z.string().url().max(4_096),
		matchingHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(MAX_KIT_FINGERPRINTS),
		originIp: z.string().max(64),
		certificate: certificateSchema,
		registeredAt: z.string().datetime().optional(),
		submissionId: z.string().regex(/^\d{1,20}$/),
	}).strict()).max(100),
	errors: z.array(z.string().max(500)).max(100),
}).strict();

export type OriginHostSnapshot = z.infer<typeof originHostSnapshotSchema>;
export type HistoricalResolution = z.infer<typeof historicalResolutionSchema>;
export type KitCollectedData = (typeof kitCollectedData)[number];

export function readOriginHostSnapshot(value: unknown): OriginHostSnapshot | undefined {
	const parsed = originHostSnapshotSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * How long after its last sighting an unverified address may still stand for
 * the site. Cloud hosts hand a released address to the next customer within
 * days; past this, a report naming it would reach a stranger.
 */
export const HISTORICAL_ADDRESS_MAX_AGE_DAYS = 14;

/**
 * The address a hoster should look the site up by: the first verified origin
 * server, else the most recently seen historical address of the reported
 * domain itself (not of its site or `www`) last seen no more than
 * `HISTORICAL_ADDRESS_MAX_AGE_DAYS` before Cloudflare named the host. Every
 * historical address is inside that host's validated networks.
 */
export function originHostAddress(snapshot: OriginHostSnapshot):
	| { verified: true; ip: string }
	| { verified: false; ip: string; resolution: HistoricalResolution }
	| undefined {
	const [server] = snapshot.servers;
	if (server) return { verified: true, ip: server.ip };
	const oldest = Date.parse(snapshot.observedAt) - HISTORICAL_ADDRESS_MAX_AGE_DAYS * 86_400_000;
	const resolution = snapshot.historicalResolutions
		.filter(({ host, lastSeen }) => host === snapshot.originalDomain && Date.parse(lastSeen) >= oldest)
		.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))[0];
	return resolution ? { verified: false, ip: resolution.ip, resolution } : undefined;
}

/** Sweep state handed from one origin-host job slice to its successor. */
export const originSweepProgressSchema = z.object({
	networks: z.array(originNetworkSchema).max(24),
	offset: z.number().int().nonnegative(),
	servers: z.array(originServerSchema.omit({ asn: true, prefix: true })).max(16),
	dnsHistory: dnsHistorySchema,
	historicalResolutions: z.array(historicalResolutionSchema).max(MAX_HISTORICAL_RESOLUTIONS),
	errors: z.array(z.string().max(500)).max(100),
}).strict();

export type OriginSweepProgress = z.infer<typeof originSweepProgressSchema>;
