import { describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";

import {
	BoundedTtlCache,
	CT_REDIRECTOR_SOURCE,
	CtTailer,
	extractDomainsFromTbsCertificate,
	isCtTailerEnabled,
	matchedRedirectorSuffix,
	parseMerkleTreeLeafDomains,
	probeRedirectorSubdomain,
	selectUsableCtLogs,
} from "./ct_tailer";
import type { ActiveCampaignWatch } from "./proactive_discovery";

// ---------------------------------------------------------------------------
// Minimal DER / RFC 6962 test fixture builders
// ---------------------------------------------------------------------------

function derLength(len: number): Buffer {
	if (len < 0x80) return Buffer.from([len]);
	if (len < 0x100) return Buffer.from([0x81, len]);
	return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTlv(tag: number, content: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const derSeq = (...items: Buffer[]) => derTlv(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTlv(0x31, Buffer.concat(items));
const derInt = (val: number) => derTlv(0x02, Buffer.from([val]));
const derOid = (bytes: number[]) => derTlv(0x06, Buffer.from(bytes));
const derUtf8 = (s: string) => derTlv(0x0c, Buffer.from(s, "utf8"));
const derOctet = (b: Buffer) => derTlv(0x04, b);
const derUtcTime = (s: string) => derTlv(0x17, Buffer.from(s, "ascii"));

// sha256WithRSAEncryption OID: 1.2.840.113549.1.1.11
const OID_SHA256_RSA = derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]);
const ALG_SHA256_RSA = derSeq(OID_SHA256_RSA, derTlv(0x05, Buffer.alloc(0)));
const OID_CN = derOid([0x55, 0x04, 0x03]);
const OID_SAN = derOid([0x55, 0x1d, 0x11]);

/** `cn: undefined` is an empty subject Name (SAN-only certificates, RFC 5280 4.1.2.6); the issuer keeps a CN. */
function buildTbsCertificateDer(options: { cn: string | undefined; sanDns?: string[]; sanIps?: number[][]; spkiDer?: Buffer }): Buffer {
	const version = derTlv(0xa0, derInt(2)); // v3
	const serial = derInt(1);
	const issuer = derSeq(derSet(derSeq(OID_CN, derUtf8(options.cn ?? "Test CA"))));
	const subject = options.cn === undefined ? derSeq() : issuer;
	const validity = derSeq(derUtcTime("260101000000Z"), derUtcTime("270101000000Z"));
	const spki = options.spkiDer ?? derSeq(ALG_SHA256_RSA, derTlv(0x03, Buffer.from([0x00, 0x01])));

	const fields = [version, serial, ALG_SHA256_RSA, issuer, validity, subject, spki];
	if (options.sanDns?.length || options.sanIps?.length) {
		const generalNames = derSeq(
			...(options.sanDns ?? []).map((dns) => derTlv(0x82, Buffer.from(dns, "ascii"))),
			...(options.sanIps ?? []).map((ip) => derTlv(0x87, Buffer.from(ip))),
		);
		const sanExt = derSeq(OID_SAN, derOctet(generalNames));
		fields.push(derTlv(0xa3, derSeq(sanExt)));
	}
	return derSeq(...fields);
}

function buildSelfSignedX509Der(options: { cn: string | undefined; sanDns?: string[]; sanIps?: number[][] }): Buffer {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 1024 });
	const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
	const tbs = buildTbsCertificateDer({ ...options, spkiDer });
	const signer = createSign("RSA-SHA256");
	signer.update(tbs);
	const signature = signer.sign(privateKey);
	const sigBitString = derTlv(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
	return derSeq(tbs, ALG_SHA256_RSA, sigBitString);
}

function buildX509LeafBase64(certDer: Buffer): string {
	const header = Buffer.alloc(15);
	header[0] = 0; // version v1
	header[1] = 0; // timestamped_entry
	header.writeBigUInt64BE(BigInt(Date.now()), 2);
	header.writeUInt16BE(0, 10); // x509_entry
	header[12] = (certDer.length >> 16) & 0xff;
	header[13] = (certDer.length >> 8) & 0xff;
	header[14] = certDer.length & 0xff;
	const extensions = Buffer.from([0x00, 0x00]);
	return Buffer.concat([header, certDer, extensions]).toString("base64");
}

function buildPrecertLeafBase64(tbsDer: Buffer): string {
	const header = Buffer.alloc(47);
	header[0] = 0; // version v1
	header[1] = 0; // timestamped_entry
	header.writeBigUInt64BE(BigInt(Date.now()), 2);
	header.writeUInt16BE(1, 10); // precert_entry
	// bytes 12..43 = 32-byte issuer_key_hash (zeroes are fine for fixture)
	header[44] = (tbsDer.length >> 16) & 0xff;
	header[45] = (tbsDer.length >> 8) & 0xff;
	header[46] = tbsDer.length & 0xff;
	const extensions = Buffer.from([0x00, 0x00]);
	return Buffer.concat([header, tbsDer, extensions]).toString("base64");
}

function sampleWatch(sldLabels: string[]): ActiveCampaignWatch {
	return {
		campaignId: 42n,
		reportId: 99n,
		sldLabels,
		cloudflareNsPairs: [],
		observedTlds: [],
		knownHosts: new Set(["notchy.top"]),
		fingerprints: [{ sha256: "a".repeat(64), pathname: "/assets/scripts/install.js", url: "https://notchy.top/assets/scripts/install.js", size: 2048 }],
		fingerprintHashes: new Set(["a".repeat(64)]),
	};
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("RFC 6962 MerkleTreeLeaf parsing", () => {
	test("parses x509_entry with SAN dNSName and strips wildcards", () => {
		const certDer = buildSelfSignedX509Der({ cn: "notchy.fit", sanDns: ["*.notchy.fit", "app.notchy.fit", "notchy.fit"] });
		const leafB64 = buildX509LeafBase64(certDer);
		expect(parseMerkleTreeLeafDomains(leafB64)).toEqual(["notchy.fit", "app.notchy.fit"]);
	});

	test("parses x509_entry CN fallback when SAN is absent", () => {
		const certDer = buildSelfSignedX509Der({ cn: "*.notchy.cc" });
		const leafB64 = buildX509LeafBase64(certDer);
		expect(parseMerkleTreeLeafDomains(leafB64)).toEqual(["notchy.cc"]);
	});

	test("parses x509_entry with an empty subject: SAN names, or none, never an error", () => {
		// Production (DigiCert Sphinx/Wyvern 2026h2): IP-address certificates carry an empty subject and
		// only `IP Address:` SAN entries. With no dNSName the CN fallback read node:crypto's
		// `X509Certificate.subject`, undefined for an empty Name, and threw for the whole batch.
		expect(parseMerkleTreeLeafDomains(buildX509LeafBase64(buildSelfSignedX509Der({ cn: undefined, sanIps: [[47, 236, 141, 69]] })))).toEqual([]);
		expect(parseMerkleTreeLeafDomains(buildX509LeafBase64(buildSelfSignedX509Der({ cn: undefined, sanDns: ["shop.notchy.fit"], sanIps: [[192, 0, 2, 1]] })))).toEqual(["shop.notchy.fit"]);
		expect(parseMerkleTreeLeafDomains(buildX509LeafBase64(buildSelfSignedX509Der({ cn: undefined })))).toEqual([]);
	});

	test("an x509_entry that is no certificate yields no names", () => {
		for (const bytes of [Buffer.alloc(0), Buffer.from([0x30, 0x03, 0x02, 0x01, 0x01]), Buffer.from([0x30, 0x82, 0xff])]) {
			expect(parseMerkleTreeLeafDomains(buildX509LeafBase64(bytes))).toEqual([]);
		}
	});

	test("parses precert_entry TBSCertificate SAN dNSName and strips wildcards", () => {
		const tbs = buildTbsCertificateDer({ cn: "ignored.example.com", sanDns: ["*.notchy.fit", "cdn.notchy.fit"] });
		const leafB64 = buildPrecertLeafBase64(tbs);
		expect(parseMerkleTreeLeafDomains(leafB64)).toEqual(["notchy.fit", "cdn.notchy.fit"]);
	});

	test("parses precert_entry TBSCertificate CN fallback when SAN is absent", () => {
		const tbs = buildTbsCertificateDer({ cn: "*.notchy.xyz" });
		expect(extractDomainsFromTbsCertificate(tbs)).toEqual(["notchy.xyz"]);
	});

	test("safely ignores truncated or unsupported leaves", () => {
		expect(parseMerkleTreeLeafDomains("")).toEqual([]);
		expect(parseMerkleTreeLeafDomains(Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]))).toEqual([]);
		expect(parseMerkleTreeLeafDomains(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 5]))).toEqual([]);
	});
});

describe("selectUsableCtLogs & env config", () => {
	test("selects only usable https logs in priority order and respects maxLogs", () => {
		const selected = selectUsableCtLogs(
			{
				operators: [
					{
						name: "Other",
						logs: [
							{ description: "Other Usable", url: "https://other.ct.example/2026/", state: { usable: { timestamp: "2026-01-01" } } },
							{ description: "Retired Log", url: "https://retired.ct.example/2025/", state: {} },
							{ description: "Insecure HTTP", url: "http://http.ct.example/2026/", state: { usable: {} } },
						],
					},
					{
						name: "Cloudflare",
						logs: [{ description: "Cloudflare 'Nimbus2026'", url: "https://ct.cloudflare.com/logs/nimbus2026/", state: { usable: {} } }],
					},
					{
						name: "Let's Encrypt",
						logs: [{ description: "Let's Encrypt 'Oak2026h2'", url: "https://oak.ct.letsencrypt.org/2026h2/", state: { usable: {} } }],
					},
					{
						name: "Google",
						logs: [{ description: "Google 'Argon2026h2'", url: "https://ct.googleapis.com/logs/us1/argon2026h2/", state: { usable: {} } }],
					},
				],
			},
			3,
		);

		expect(selected.map((l) => l.url)).toEqual([
			"https://oak.ct.letsencrypt.org/2026h2",
			"https://ct.googleapis.com/logs/us1/argon2026h2",
			"https://ct.cloudflare.com/logs/nimbus2026",
		]);
	});

	test("prefers the shards today's certificates go to, and drops those that hold none any more or not yet", () => {
		// The list of 2026-12-31: eight slots held three shards ending that night and three of late 2027, none of Sectigo's.
		const shard = (description: string, start: string, end: string) => ({ description, url: `https://${description.toLowerCase()}.example/`, state: { usable: {} }, temporal_interval: { start_inclusive: `${start}T00:00:00Z`, end_exclusive: `${end}T00:00:00Z` } });
		const list = { operators: [
			{ name: "DigiCert", logs: [shard("Sphinx2026h2", "2026-07-01", "2027-01-01"), shard("Sphinx2027h1", "2027-01-01", "2027-07-01"), shard("Sphinx2027h2", "2027-07-01", "2028-01-01"), shard("Sphinx2028h1", "2028-01-01", "2028-07-01")] },
			{ name: "Sectigo", logs: [shard("Tiger2027h1", "2027-01-01", "2027-07-01")] },
			{ name: "Unsharded", logs: [{ description: "Whole", url: "https://whole.example/", state: { usable: {} } }] },
		] };
		const names = (now: string, max = 8) => selectUsableCtLogs(list, max, Date.parse(now)).map(({ description }) => description);
		expect(names("2026-12-31T12:00:00Z", 3)).toEqual(["Sphinx2027h1", "Tiger2027h1", "Whole"]);
		expect(names("2026-12-31T12:00:00Z")).toEqual(["Sphinx2027h1", "Tiger2027h1", "Whole", "Sphinx2026h2", "Sphinx2027h2"]);
		expect(names("2027-01-01T00:00:00Z")).toEqual(["Sphinx2027h1", "Tiger2027h1", "Whole", "Sphinx2027h2"]);
		expect(names("2027-07-02T00:00:00Z")).toEqual(["Sphinx2027h2", "Whole", "Sphinx2028h1"]);
	});

	test("isCtTailerEnabled defaults to true unless explicitly false/0", () => {
		expect(isCtTailerEnabled({})).toBe(true);
		expect(isCtTailerEnabled({ CT_TAILER_ENABLED: "true" })).toBe(true);
		expect(isCtTailerEnabled({ CT_TAILER_ENABLED: "false" })).toBe(false);
		expect(isCtTailerEnabled({ CT_TAILER_ENABLED: "FALSE" })).toBe(false);
		expect(isCtTailerEnabled({ CT_TAILER_ENABLED: "0" })).toBe(false);
	});
});

describe("BoundedTtlCache", () => {
	test("evicts oldest entries at capacity and expires entries after TTL", () => {
		let now = 1_000;
		const cache = new BoundedTtlCache(2, 500, () => now);
		cache.add("a");
		cache.add("b");
		expect(cache.has("a")).toBe(true);
		expect(cache.has("b")).toBe(true);

		cache.add("c");
		expect(cache.size).toBe(2);
		expect(cache.has("a")).toBe(false);
		expect(cache.has("b")).toBe(true);
		expect(cache.has("c")).toBe(true);

		now = 1_600;
		expect(cache.has("b")).toBe(false);
		expect(cache.has("c")).toBe(false);
	});
});

describe("CtTailer polling & resilience", () => {
	test("initializes at tip, polls new entries, deduplicates matches, and invokes verifier", async () => {
		let treeSize = 1_000;
		const precertNotchy = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "notchy.fit", sanDns: ["*.notchy.fit"] }));
		const precertUnrelated = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "unrelated-shop.com", sanDns: ["unrelated-shop.com"] }));
		const requestedUrls: string[] = [];

		const fetch = async (input: string | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.endsWith("/log_list.json")) {
				return new Response(
					JSON.stringify({
						operators: [
							{ name: "Let's Encrypt", logs: [{ description: "Oak2026", url: "https://oak.test/2026/", state: { usable: {} } }] },
						],
					}),
					{ status: 200 },
				);
			}
			if (url === "https://oak.test/2026/ct/v1/get-sth") {
				return new Response(JSON.stringify({ tree_size: treeSize }), { status: 200 });
			}
			if (url.startsWith("https://oak.test/2026/ct/v1/get-entries")) {
				// Return two duplicate precerts for notchy.fit + one unrelated domain.
				return new Response(
					JSON.stringify({
						entries: [
							{ leaf_input: precertNotchy },
							{ leaf_input: precertNotchy },
							{ leaf_input: precertUnrelated },
						],
					}),
					{ status: 200 },
				);
			}
			return new Response("not found", { status: 404 });
		};

		const verifiedDomains: string[] = [];
		const tailer = new CtTailer({
			fetch,
			logListUrl: "https://ct.test/log_list.json",
			loadWatches: async () => [sampleWatch(["notchy"])],
			verifyCandidate: async ({ domain, source }) => {
				expect(source).toBe("ct_log");
				verifiedDomains.push(domain);
				return { status: "verified", url: `https://${domain}/`, matchedHashes: ["a".repeat(64)], matchedVia: "direct_asset", probedUrls: [] };
			},
		});

		// First poll initializes cursor at live tip (1000) without fetching old entries.
		const initSummary = await tailer.pollOnce();
		expect(initSummary.logsPolled).toBe(0);
		expect(tailer.getCursors()).toHaveLength(1);
		expect(tailer.getCursors()[0]!.nextIndex).toBe(1_000);
		expect(requestedUrls.some((u) => u.includes("get-entries"))).toBe(false);

		// Tree advances by 3 entries -> second poll fetches 1000..1002 and probes notchy.fit once (deduped).
		treeSize = 1_003;
		const pollSummary = await tailer.pollOnce();
		expect(pollSummary).toEqual({
			logsPolled: 1,
			entriesProcessed: 3,
			entriesSkipped: 0,
			candidatesChecked: 1,
			candidatesVerified: 1,
		});
		expect(verifiedDomains).toEqual(["notchy.fit"]);
		expect(tailer.getCursors()[0]!.nextIndex).toBe(1_003);
	});

	test("applies bounded skip-ahead when a log advances faster than maxEntriesPerPoll", async () => {
		let treeSize = 100;
		const precert = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "other.com", sanDns: ["other.com"] }));
		const entryRanges: string[] = [];

		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/log_list.json")) {
				return new Response(
					JSON.stringify({ operators: [{ name: "LE", logs: [{ description: "Oak", url: "https://oak.test/", state: { usable: {} } }] }] }),
					{ status: 200 },
				);
			}
			if (url.endsWith("/ct/v1/get-sth")) return new Response(JSON.stringify({ tree_size: treeSize }), { status: 200 });
			if (url.includes("/ct/v1/get-entries")) {
				const parsed = new URL(url);
				const start = Number(parsed.searchParams.get("start"));
				const end = Number(parsed.searchParams.get("end"));
				entryRanges.push(`${start}-${end}`);
				const count = end - start + 1;
				return new Response(JSON.stringify({ entries: Array.from({ length: count }, () => ({ leaf_input: precert })) }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const tailer = new CtTailer({
			fetch,
			logListUrl: "https://ct.test/log_list.json",
			maxEntriesPerPoll: 10,
			chunkSize: 5,
			loadWatches: async () => [sampleWatch(["notchy"])],
		});

		await tailer.pollOnce(); // init at 100
		treeSize = 5_100; // jumped by 5,000
		const summary = await tailer.pollOnce();
		expect(summary.entriesSkipped).toBe(4_990);
		expect(summary.entriesProcessed).toBe(10);
		expect(entryRanges).toEqual(["5090-5094", "5095-5099"]);
		expect(tailer.getCursors()[0]!.nextIndex).toBe(5_100);
	});

	test("isolates failing logs and verifier errors without aborting healthy logs", async () => {
		let treeSize = 50;
		const precert = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "notchy.fit", sanDns: ["notchy.fit"] }));
		const errors: string[] = [];

		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/log_list.json")) {
				return new Response(
					JSON.stringify({
						operators: [
							{
								name: "Let's Encrypt",
								logs: [
									{ description: "Oak Broken", url: "https://broken.test/", state: { usable: {} } },
									{ description: "Oak Healthy", url: "https://healthy.test/", state: { usable: {} } },
								],
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url.startsWith("https://broken.test/")) {
				if (treeSize > 50) return new Response("boom", { status: 500 });
				return new Response(JSON.stringify({ tree_size: treeSize }), { status: 200 });
			}
			if (url === "https://healthy.test/ct/v1/get-sth") return new Response(JSON.stringify({ tree_size: treeSize }), { status: 200 });
			if (url.startsWith("https://healthy.test/ct/v1/get-entries")) {
				return new Response(JSON.stringify({ entries: [{ leaf_input: precert }] }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const tailer = new CtTailer({
			fetch,
			logListUrl: "https://ct.test/log_list.json",
			loadWatches: async () => [sampleWatch(["notchy"])],
			verifyCandidate: async () => {
				throw new Error("verifier transient error");
			},
			onError: (ctx) => errors.push(ctx),
		});

		await tailer.pollOnce(); // init both logs at 50
		treeSize = 51;
		const summary = await tailer.pollOnce();
		expect(summary.logsPolled).toBe(1);
		expect(summary.candidatesChecked).toBe(1);
		expect(summary.candidatesVerified).toBe(0);
		expect(errors.some((e) => e.includes("Oak Broken"))).toBe(true);
		expect(errors.some((e) => e.includes("verify notchy.fit"))).toBe(true);
	});

	/** Two logs of a list the test edits, each answering its tree size or an HTTP error. */
	function listedLogs() {
		const state = { now: Date.parse("2026-12-31T12:00:00Z"), listed: ["a", "b"], listStatus: 200, sizes: { a: 10, b: 20, c: 30 } as Record<string, number | "down"> };
		const errors: string[] = [];
		const tailer = new CtTailer({
			now: () => state.now,
			logListUrl: "https://ct.test/log_list.json",
			loadWatches: async () => [],
			loadRedirectorSuffixes: async () => [],
			onError: (context) => errors.push(context),
			fetch: async (input) => {
				const url = String(input);
				if (url.endsWith("/log_list.json")) return state.listStatus === 200
					? Response.json({ operators: [{ name: "Op", logs: state.listed.map((name) => ({ description: name, url: `https://${name}.test/`, state: { usable: {} } })) }] })
					: new Response("no", { status: state.listStatus });
				const size = state.sizes[new URL(url).hostname.split(".")[0]!]!;
				return size === "down" ? new Response("unavailable", { status: 503 }) : Response.json({ tree_size: size });
			},
		});
		return { state, errors, tailer, cursors: () => Object.fromEntries(tailer.getCursors().map(({ log, nextIndex }) => [log.description, nextIndex])) };
	}

	test("reads the log list again every day: kept logs go on where they were, new ones start at their tip, dropped ones end", async () => {
		const { state, tailer, cursors } = listedLogs();
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10, b: 20 });
		state.listed = ["b", "c"];
		state.sizes.b = 25;
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10, b: 25 });
		state.now += 24 * 3_600_000;
		state.sizes.b = 26;
		await tailer.pollOnce();
		expect(cursors()).toEqual({ b: 26, c: 30 });
	});

	test("an unreadable list keeps the logs it has; a log that was down is taken in minutes later", async () => {
		const { state, errors, tailer, cursors } = listedLogs();
		state.sizes.b = "down";
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10 });
		state.sizes.b = 21;
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10 });
		state.now += 5 * 60_000;
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10, b: 21 });
		state.now += 24 * 3_600_000;
		state.listStatus = 500;
		await tailer.pollOnce();
		expect(cursors()).toEqual({ a: 10, b: 21 });
		expect(errors.filter((context) => context === "discover logs")).toHaveLength(1);
	});

	test("a log that stays down is reported once, and again only after it answered", async () => {
		// Wyvern2027h1 answered 503 for two days: 1,400 identical stack traces hid every other line of the log.
		const { state, errors, tailer } = listedLogs();
		await tailer.pollOnce();
		state.sizes.a = "down";
		for (let poll = 0; poll < 5; poll += 1) await tailer.pollOnce();
		expect(errors).toEqual(["poll a"]);
		state.sizes.a = 11;
		await tailer.pollOnce();
		state.sizes.a = "down";
		await tailer.pollOnce();
		expect(errors).toEqual(["poll a", "poll a"]);
	});

	test("watches confirmed redirector suffixes (e.g. *.s.gy), deduplicates certs, and probes subdomains even with no SLD watches", async () => {
		let treeSize = 200;
		const precertAlcove = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "alcove.s.gy", sanDns: ["alcove.s.gy"] }));
		const precertBareApex = buildPrecertLeafBase64(buildTbsCertificateDer({ cn: "s.gy", sanDns: ["s.gy"] }));

		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url.endsWith("/log_list.json")) {
				return new Response(
					JSON.stringify({ operators: [{ name: "LE", logs: [{ description: "Oak2026", url: "https://oak.test/", state: { usable: {} } }] }] }),
					{ status: 200 },
				);
			}
			if (url === "https://oak.test/ct/v1/get-sth") return new Response(JSON.stringify({ tree_size: treeSize }), { status: 200 });
			if (url.startsWith("https://oak.test/ct/v1/get-entries")) {
				return new Response(JSON.stringify({ entries: [{ leaf_input: precertAlcove }, { leaf_input: precertAlcove }, { leaf_input: precertBareApex }] }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		};

		const probed: string[] = [];
		const tailer = new CtTailer({
			fetch,
			logListUrl: "https://ct.test/log_list.json",
			loadWatches: async () => [],
			loadRedirectorSuffixes: async () => ["s.gy"],
			probeRedirector: async ({ domain }) => {
				probed.push(domain);
				return { status: "submitted", probeUrl: `https://${domain}/mac`, targetUrl: "https://alcovemac.net/" };
			},
		});

		await tailer.pollOnce();
		expect(tailer.watchedRedirectorCount).toBe(1);
		treeSize = 203;
		const summary = await tailer.pollOnce();
		expect(probed).toEqual(["alcove.s.gy"]);
		expect(summary).toEqual({ logsPolled: 1, entriesProcessed: 3, entriesSkipped: 0, candidatesChecked: 1, candidatesVerified: 1 });
	});
});

describe("watched redirector subdomain probing", () => {
	test("matchedRedirectorSuffix matches subdomains only, not bare apex or unrelated suffixes", () => {
		const suffixes = new Set(["s.gy"]);
		expect(matchedRedirectorSuffix("alcove.s.gy", suffixes)).toBe("s.gy");
		expect(matchedRedirectorSuffix("s.gy", suffixes)).toBeUndefined();
		expect(matchedRedirectorSuffix("not-s.gy", suffixes)).toBeUndefined();
	});

	test("probes common paths with manual redirect and submits the first external non-popular 3xx target", async () => {
		const requested: string[] = [];
		const submitted: Array<{ url: string; source?: string; fairKey?: string }> = [];
		const fetch = async (input: string | URL) => {
			const url = String(input);
			requested.push(url);
			if (url === "https://alcove.s.gy/") return new Response("ok", { status: 200 });
			if (url === "https://alcove.s.gy/mac") return new Response(null, { status: 302, headers: { location: "https://alcovemac.net/" } });
			return new Response("not found", { status: 404 });
		};

		const result = await probeRedirectorSubdomain(
			{ domain: "alcove.s.gy" },
			{
				fetch,
				loadPopularDomains: async () => new Set(["google.com"]) as never,
				findSubmissionIdByDedupeKey: async () => undefined,
				submit: async (opts) => {
					submitted.push({ url: opts.url, source: opts.source, fairKey: opts.fairKey });
					return { id: 1n, status: "queued" };
				},
			},
		);

		expect(requested).toEqual(["https://alcove.s.gy/", "https://alcove.s.gy/mac"]);
		expect(result).toEqual({ status: "submitted", probeUrl: "https://alcove.s.gy/mac", targetUrl: "https://alcovemac.net/" });
		expect(submitted).toEqual([{ url: "https://alcove.s.gy/mac", source: `${CT_REDIRECTOR_SOURCE}:alcove.s.gy`, fairKey: `source:${CT_REDIRECTOR_SOURCE}` }]);
	});

	test("skips same-site, shortener-service, popular-site, and already-submitted redirects", async () => {
		const fetch = async (input: string | URL) => {
			const url = String(input);
			if (url === "https://alcove.s.gy/") return new Response(null, { status: 301, headers: { location: "https://alcove.s.gy/home" } });
			if (url === "https://alcove.s.gy/mac") return new Response(null, { status: 302, headers: { location: "https://short.io/suspended" } });
			if (url === "https://alcove.s.gy/macos") return new Response(null, { status: 302, headers: { location: "https://popular.com/landing" } });
			if (url === "https://alcove.s.gy/dev") return new Response(null, { status: 302, headers: { location: "https://already-known.net/" } });
			return new Response("not found", { status: 404 });
		};
		const submitted: string[] = [];
		const result = await probeRedirectorSubdomain(
			{ domain: "alcove.s.gy" },
			{
				fetch,
				loadPopularDomains: async () => new Set(["popular.com"]) as never,
				findSubmissionIdByDedupeKey: async (key) => (key.includes("already-known.net") ? 42n : undefined),
				submit: async (opts) => {
					submitted.push(opts.url);
					return { id: 1n, status: "queued" };
				},
			},
		);
		expect(result).toEqual({ status: "skipped", reason: "existing_submission" });
		expect(submitted).toEqual([]);
	});
});
