import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { AbuseRepository } from "../abuse/repository";
import { ArtifactsEntity } from "../db/entities/artifacts";
import { SubmissionsEntity } from "../db/entities/submissions";
import { useTemporaryDatabase } from "../db/test_helpers";
import { recordSiteCheck } from "../liveness/repository";
import { sha256Hex } from "../util/hash";
import { isUuid, uuidV5 } from "../util/uuid";
import { buildPublicFeed, PHISHING_CSV_HEADER, type PublicFeed } from "./feed";
import type { ExtractedIndicator } from "./indicators";
import type { CampaignSite } from "./members";
import { campaignEventUuid, type MispEvent, type MispManifestEntry } from "./misp";
import { createExfiltrationCanaries } from "../exfiltration/canaries";
import { buildDossier } from "../referral/dossier";
import { getPublicCampaign, loadPublicCampaign } from "./public_view";
import { CampaignRepository } from "./repository";
import { confirmedCase } from "./test_sites";

useTemporaryDatabase();

/** Every secret one campaign's sites published, fresh per call: none may reach the feed. */
function secrets() {
	const digits = (length: number) => [...randomBytes(length)].map((byte) => (byte % 10).toString()).join("").replace(/^0/, "9");
	const botId = digits(10);
	const webhookId = digits(19);
	return {
		botId,
		webhookId,
		telegramSecret: `AAE${randomBytes(24).toString("base64url")}`,
		chatId: `-100${digits(10)}`,
		discordToken: randomBytes(36).toString("base64url"),
		guildId: digits(18),
		channelId: digits(18),
		iban: `DE${digits(20)}`,
		// What visitors' visits entered, and the address of a victim a lure link was made for.
		canary: createExfiltrationCanaries(),
		victim: `victim.${digits(6)}@mail-test.example`,
	};
}

/** Every form a person's address or our canary takes in a URL. */
const personForms = (secret: Secrets) => [secret.victim, encodeURIComponent(secret.victim), Buffer.from(secret.victim).toString("base64").replace(/=+$/, ""), secret.canary.email, encodeURIComponent(secret.canary.email), secret.canary.marker];
type Secrets = ReturnType<typeof secrets>;

const BTC = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
const ETH = "0x52908400098527886e0f7030069857d2e4169ee7";
const TRON = "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7";
const KIT_SCRIPT = "a".repeat(64);
const PAGE_BODY = "b".repeat(64);
const PAGE_STRUCTURE = "c".repeat(64);
const LIBRARY = "d".repeat(64);
const MALWARE = "e".repeat(64);
const DELIVERY = "f".repeat(64);

/** One indicator of every kind and shape a site can show, its secrets included. */
function everyIndicator(secret: Secrets, domain: string): ExtractedIndicator[] {
	return [
		{
			kind: "operator_server", value: `telegram-bot:${secret.botId}`, links: true,
			evidence: { roles: ["receives_data"], backendKind: "telegram_bot", endpointUrl: `https://api.telegram.org/bot${secret.botId}:${secret.telegramSecret}/sendMessage?chat_id=${secret.chatId}`, method: "POST", telegram: { token: `${secret.botId}:${secret.telegramSecret}`, botId: secret.botId, username: "parcel_drop_bot", chatId: secret.chatId } },
		},
		{
			kind: "operator_server", value: `discord-webhook:${secret.webhookId}`, links: true,
			evidence: { roles: ["receives_data"], backendKind: "discord_webhook", endpointUrl: `https://discord.com/api/webhooks/${secret.webhookId}/${secret.discordToken}`, method: "POST", discord: { webhookId: secret.webhookId, token: secret.discordToken, guildId: secret.guildId, channelId: secret.channelId, name: "loot" } },
		},
		{
			kind: "operator_server", value: "host:collector-test.net", links: true,
			evidence: { roles: ["receives_data", "delivers_malware"], endpointUrl: `https://collector-test.net/gate.php?login=${encodeURIComponent(secret.canary.email)}&step=2`, method: "GET", delivered: { url: `https://collector-test.net/${Buffer.from(secret.victim).toString("base64url")}/stage2.exe`, sha256: MALWARE, via: "pasted_command" } },
		},
		// A public platform's host links nothing and is not the operator's.
		{ kind: "operator_server", value: "host:script.google.com", links: false, evidence: { roles: ["receives_data"], endpointUrl: "https://script.google.com/macros/s/x/exec" } },
		{ kind: "operator_server", value: "host:203.0.113.77", links: true, evidence: { roles: ["receives_data"], endpointUrl: "http://203.0.113.77/post" } },
		{ kind: "payment_receiver", value: `iban:${secret.iban}`, links: true, evidence: { receiverKind: "iban", receiver: secret.iban } },
		{ kind: "payment_receiver", value: `bitcoin:${BTC}`, links: true, evidence: { receiverKind: "bitcoin", receiver: BTC } },
		{ kind: "payment_receiver", value: `ethereum:${ETH}`, links: true, evidence: { receiverKind: "ethereum", receiver: ETH } },
		{ kind: "payment_receiver", value: `tron:${TRON}`, links: true, evidence: { receiverKind: "tron", receiver: TRON } },
		{ kind: "delivery_command", value: DELIVERY, links: true, evidence: { template: "powershell -enc <blob>" } },
		{ kind: "kit_fingerprint", value: KIT_SCRIPT, links: true, evidence: { fileKind: "script", url: `https://${domain}/assets/kit.js?v=2`, size: 18_000 } },
		{ kind: "kit_fingerprint", value: PAGE_BODY, links: true, evidence: { fileKind: "page_document", url: `https://${domain}/`, size: 9_000 } },
		{ kind: "kit_fingerprint", value: PAGE_STRUCTURE, links: true, evidence: { fileKind: "page_structure", url: `https://${domain}/`, size: 900 } },
		{ kind: "kit_fingerprint", value: LIBRARY, links: false, evidence: { fileKind: "script", url: `https://${domain}/jquery.min.js`, size: 90_000, library: "jquery@3.7.1" } },
		{ kind: "origin_ip", value: "198.51.100.23", links: false, evidence: { network: "EXAMPLE-NET", country: "NL", asns: [{ asn: 64500, name: "Example Hosting" }], abuseEmail: "abuse@example.net" } },
		{ kind: "registered_domain", value: domain, links: true, evidence: {} },
	];
}

const BRAND = { name: "Bank \"Best\", Inc.", officialUrl: "https://www.bestbank.example/" };

/** A confirmed site whose analysis found it impersonating BRAND, with its indicators recorded. */
async function site(id: bigint, url: string, indicators: ExtractedIndicator[]): Promise<{ member: CampaignSite; campaignId: bigint }> {
	const [member] = await confirmedCase(id, { url, routes: [{ hops: [], siteAssessments: [{ hopIndex: 0, finding: "phishing", phishingBasis: "credential_theft", impersonatedBrand: BRAND }] }] });
	await CampaignRepository.saveSiteFacts(member!, { language: "en", thumbnailArtifactId: null, blankCapture: false });
	const campaignId = (await CampaignRepository.recordIndicators(member!, indicators))!;
	return { member: member!, campaignId };
}

const eventOf = (feed: PublicFeed, campaignId: bigint): MispEvent => JSON.parse(feed.events.get(campaignEventUuid(campaignId))!.body).Event;
const manifestOf = (feed: PublicFeed): Record<string, MispManifestEntry> => JSON.parse(feed.manifest.body);
const attributes = (event: MispEvent): Array<{ type: string; category: string; value: string; to_ids: boolean }> => event.Attribute.map(({ type, category, value, to_ids }) => ({ type, category, value, to_ids }));

/** RFC 4180 reader, for checking that what the feed writes reads back as written. */
function parseCsv(input: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	for (let index = 0; index < input.length; index += 1) {
		const character = input[index]!;
		if (quoted) {
			if (character === "\"" && input[index + 1] === "\"") (cell += "\"", index += 1);
			else if (character === "\"") quoted = false;
			else cell += character;
		} else if (character === "\"") quoted = true;
		else if (character === ",") (row.push(cell), cell = "");
		else if (character === "\r" && input[index + 1] === "\n") (row.push(cell), rows.push(row), row = [], cell = "", index += 1);
		else cell += character;
	}
	expect(cell).toBe("");
	expect(row).toEqual([]);
	return rows;
}

/** The categories the MISP core format allows each attribute type we emit (misp-rfc misp-core-format, "categories"). */
const CATEGORIES: Record<string, string[]> = {
	url: ["External analysis", "Network activity", "Payload delivery"],
	domain: ["External analysis", "Network activity", "Payload delivery"],
	hostname: ["External analysis", "Network activity", "Payload delivery"],
	"ip-dst": ["External analysis", "Network activity", "Payload delivery"],
	sha256: ["Artifacts dropped", "External analysis", "Payload delivery", "Payload installation"],
	btc: ["Financial fraud"],
	text: ["Antivirus detection", "Artifacts dropped", "Attribution", "External analysis", "Financial fraud", "Internal reference", "Network activity", "Other", "Payload delivery", "Payload installation", "Payload type", "Persistence mechanism", "Person", "Social network", "Support Tool"],
	link: ["Antivirus detection", "External analysis", "Internal reference", "Payload delivery", "Support Tool"],
};
const DIGITS = /^\d+$/;

/** What the MISP core format requires of an event and its attributes, with the types it requires (all strings but `published` and `to_ids`). */
function expectMispCoreEvent(event: MispEvent) {
	expect(isUuid(event.uuid)).toBe(true);
	expect(event.info.length).toBeGreaterThan(0);
	expect(event.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	for (const field of ["threat_level_id", "analysis", "timestamp", "publish_timestamp", "distribution"] as const) expect(event[field]).toMatch(DIGITS);
	expect(["1", "2", "3", "4"]).toContain(event.threat_level_id);
	expect(["0", "1", "2"]).toContain(event.analysis);
	expect(event.published).toBe(true);
	expect(isUuid(event.Orgc.uuid)).toBe(true);
	expect(event.Orgc.name).toBe("Phishing Support");
	expect(event.Tag.map((tag) => tag.name)).toContain("tlp:clear");
	for (const tag of event.Tag) expect(tag).toEqual({ name: expect.any(String), colour: expect.stringMatching(/^#[0-9a-f]{6}$/), exportable: true });
	const keys = new Set<string>();
	for (const attribute of event.Attribute) {
		expect(isUuid(attribute.uuid)).toBe(true);
		expect(CATEGORIES[attribute.type]).toContain(attribute.category);
		expect(typeof attribute.value).toBe("string");
		expect(attribute.value.length).toBeGreaterThan(0);
		expect(typeof attribute.to_ids).toBe("boolean");
		expect(attribute.timestamp).toMatch(DIGITS);
		expect(Number(attribute.timestamp)).toBeLessThanOrEqual(Number(event.timestamp));
		expect(attribute.distribution).toBe("5");
		expect(typeof attribute.comment).toBe("string");
		keys.add(`${attribute.type}|${attribute.value}`);
	}
	expect(keys.size).toBe(event.Attribute.length);
	expect(new Set(event.Attribute.map((attribute) => attribute.uuid)).size).toBe(event.Attribute.length);
}

describe("deterministic UUIDs", () => {
	test("uuidV5 matches RFC 9562's example and rejects a malformed namespace", () => {
		// RFC 9562 Appendix A.4: "www.example.com" in the DNS namespace.
		expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
		expect(() => uuidV5("x", "not-a-uuid")).toThrow(TypeError);
	});

	test("a campaign's event UUID depends only on its id: version 5, stable, distinct per id, the same for a string or bigint id", () => {
		const uuid = campaignEventUuid(384401854580134038n);
		expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(campaignEventUuid("384401854580134038")).toBe(uuid);
		expect(campaignEventUuid(384401854580134039n)).not.toBe(uuid);
		// Pinned: a changed namespace or name scheme would fork every consumer's copy of every event.
		expect(campaignEventUuid(1n)).toBe(uuidV5("campaign:1", "6f1b8f63-2c4e-4c55-9b8e-5d0b3c7a91e4"));
	});

	test("rendering twice gives byte-identical files: same event and attribute UUIDs, same ETags", async () => {
		const secret = secrets();
		const { campaignId } = await site(1n, "https://kit-one-test.com/login", everyIndicator(secret, "kit-one-test.com"));
		const [first, second] = [await buildPublicFeed(), await buildPublicFeed()];
		expect(second.manifest).toEqual(first.manifest);
		expect(second.csv).toEqual(first.csv);
		expect([...second.events.keys()]).toEqual([campaignEventUuid(campaignId)]);
		expect(second.events.get(campaignEventUuid(campaignId))).toEqual(first.events.get(campaignEventUuid(campaignId))!);
		// An attribute's UUID is its event's and its own type and value: the same in another render, distinct across events.
		const attribute = eventOf(first, campaignId).Attribute.find((each) => each.type === "domain")!;
		expect(attribute.uuid).toBe(uuidV5("domain|kit-one-test.com", campaignEventUuid(campaignId)));
	});
});

describe("a campaign's MISP event", () => {
	test("carries every public indicator in its MISP type, and only those", async () => {
		const secret = secrets();
		const { campaignId } = await site(1n, "https://kit-one-test.com/login", everyIndicator(secret, "kit-one-test.com"));
		// A second site on a platform: its bot links it, it registered no domain of its own.
		await site(2n, "https://parcel-redirect.pages.dev/track?id=1", [everyIndicator(secret, "unused")[0]!]);
		const event = eventOf(await buildPublicFeed(), campaignId);
		expectMispCoreEvent(event);
		expect(event.info).toStartWith(`Phishing campaign ${campaignId}: `);
		expect(event.uuid).toBe(campaignEventUuid(campaignId));
		expect(attributes(event).sort((a, b) => `${a.type}${a.value}`.localeCompare(`${b.type}${b.value}`))).toEqual([
			{ type: "btc", category: "Financial fraud", value: BTC, to_ids: true },
			{ type: "domain", category: "Network activity", value: "kit-one-test.com", to_ids: true },
			{ type: "hostname", category: "Network activity", value: "collector-test.net", to_ids: true },
			{ type: "ip-dst", category: "Network activity", value: "198.51.100.23", to_ids: false },
			{ type: "ip-dst", category: "Network activity", value: "203.0.113.77", to_ids: true },
			{ type: "link", category: "External analysis", value: `https://phishing.support/campaigns/${campaignId}`, to_ids: false },
			{ type: "sha256", category: "Payload delivery", value: KIT_SCRIPT, to_ids: true },
			{ type: "sha256", category: "Payload delivery", value: MALWARE, to_ids: true },
			{ type: "text", category: "Social network", value: secret.webhookId, to_ids: false },
			{ type: "text", category: "Social network", value: secret.botId, to_ids: false },
			{ type: "text", category: "Financial fraud", value: ETH, to_ids: false },
			{ type: "text", category: "Financial fraud", value: TRON, to_ids: false },
			{ type: "url", category: "Network activity", value: "http://203.0.113.77/post", to_ids: true },
			{ type: "url", category: "Network activity", value: "https://collector-test.net/gate.php?login=redacted&step=redacted", to_ids: true },
			{ type: "url", category: "Payload delivery", value: "https://collector-test.net/redacted/stage2.exe", to_ids: true },
			{ type: "url", category: "Network activity", value: "https://kit-one-test.com/login", to_ids: true },
			{ type: "url", category: "Network activity", value: "https://parcel-redirect.pages.dev/track?id=redacted", to_ids: true },
		].sort((a, b) => `${a.type}${a.value}`.localeCompare(`${b.type}${b.value}`)));
		const comment = (value: string) => event.Attribute.find((attribute) => attribute.value === value)!.comment;
		expect(comment(secret.botId)).toBe("Telegram bot ID (@parcel_drop_bot) receiving what visitors enter, seen on 2 sites");
		expect(comment(secret.webhookId)).toBe("Discord webhook ID receiving what visitors enter, seen on 1 site");
		expect(comment(ETH)).toBe("Ethereum wallet the pages ask visitors to pay, seen on 1 site");
		expect(comment(TRON)).toBe("TRON wallet the pages ask visitors to pay, seen on 1 site");
		expect(comment(KIT_SCRIPT)).toBe("Phishing kit script kit.js, seen on 1 site");
		expect(comment(MALWARE)).toBe("Malware fetched by the command visitors are made to paste from https://collector-test.net/redacted/stage2.exe");
		expect(comment("collector-test.net")).toBe("Operator server that receives what visitors enter and delivers malware, seen on 1 site");
		expect(comment("198.51.100.23")).toBe("Server behind 1 site (EXAMPLE-NET, AS64500 Example Hosting, NL); may be shared hosting");
		// Never a platform's registrable domain, a public platform's host, a library, our own page fingerprints or a command template.
		const values = event.Attribute.map((attribute) => attribute.value);
		for (const absent of ["pages.dev", "parcel-redirect.pages.dev", "script.google.com", "https://script.google.com/macros/s/x/exec", LIBRARY, PAGE_BODY, PAGE_STRUCTURE, DELIVERY]) expect(values).not.toContain(absent);
	});

	test("links each site's screenshot as an absolute URL when the page shows one, never a blank capture", async () => {
		const { member, campaignId } = await site(1n, "https://kit-one-test.com/", [{ kind: "registered_domain", value: "kit-one-test.com", links: true, evidence: {} }]);
		await ArtifactsEntity.saveBuffer({ submissionId: 1n, name: "website.png", kind: "website_png", mimeType: "image/png", buffer: Buffer.from("png") });
		const view = (await loadPublicCampaign(campaignId))!.view;
		const screenshot = view.sites[0]!.screenshotUrl;
		expect(screenshot).toMatch(/^\/api\/artifacts\/\d+$/);
		const links = (feed: PublicFeed) => eventOf(feed, campaignId).Attribute.filter((attribute) => attribute.type === "link").map(({ value, comment }) => [value, comment]);
		expect(links(await buildPublicFeed())).toEqual([
			[`https://phishing.support/campaigns/${campaignId}`, "Public campaign page with every site, its evidence and takedown status"],
			[`https://phishing.support${screenshot}`, "Screenshot of https://kit-one-test.com/"],
		]);
		await CampaignRepository.saveSiteFacts(member, { language: null, thumbnailArtifactId: null, blankCapture: true });
		expect(links(await buildPublicFeed())).toEqual([[`https://phishing.support/campaigns/${campaignId}`, "Public campaign page with every site, its evidence and takedown status"]]);
	});

	test("its timestamp moves with what it shows: a new member, a new title; Last-Modified follows", async () => {
		const secret = secrets();
		const { campaignId } = await site(1n, "https://kit-one-test.com/", everyIndicator(secret, "kit-one-test.com"));
		const before = (await loadPublicCampaign(campaignId))!.changedAt;
		await Bun.sleep(5);
		await CampaignRepository.saveDescription(campaignId, { title: "Parcel scam", summary: "Fake parcel fees.", siteCount: 1 });
		const retitled = (await loadPublicCampaign(campaignId))!.changedAt;
		expect(retitled.getTime()).toBeGreaterThan(before.getTime());
		await Bun.sleep(5);
		await site(2n, "https://kit-two-test.com/", [everyIndicator(secret, "kit-two-test.com")[0]!]);
		const grown = (await loadPublicCampaign(campaignId))!;
		expect(grown.changedAt.getTime()).toBeGreaterThan(retitled.getTime());
		const feed = await buildPublicFeed();
		const event = eventOf(feed, campaignId);
		expect(event.info).toBe(`Phishing campaign ${campaignId}: Parcel scam`);
		expect(event.timestamp).toBe(Math.floor(grown.changedAt.getTime() / 1000).toString());
		expect(feed.events.get(event.uuid)!.lastModified).toEqual(grown.changedAt);
	});
});

describe("the manifest", () => {
	test("lists every event with its head as the event file has it and the file's SHA-256", async () => {
		const secret = secrets();
		const one = await site(1n, "https://kit-one-test.com/", everyIndicator(secret, "kit-one-test.com"));
		const two = await site(2n, "https://other-test.org/", [{ kind: "registered_domain", value: "other-test.org", links: true, evidence: {} }]);
		expect(one.campaignId).not.toBe(two.campaignId);
		const feed = await buildPublicFeed();
		const manifest = manifestOf(feed);
		expect(Object.keys(manifest).sort()).toEqual([campaignEventUuid(one.campaignId), campaignEventUuid(two.campaignId)].sort());
		expect([...feed.events.keys()].sort()).toEqual(Object.keys(manifest).sort());
		for (const [uuid, entry] of Object.entries(manifest)) {
			const document = feed.events.get(uuid)!;
			const { Event: event } = JSON.parse(document.body) as { Event: MispEvent };
			expect(event.uuid).toBe(uuid);
			expect(entry).toEqual({ info: event.info, Orgc: event.Orgc, analysis: event.analysis, threat_level_id: event.threat_level_id, timestamp: event.timestamp, date: event.date, published: true, Tag: event.Tag, "integrity:sha256": sha256Hex(document.body) });
			expect(document.etag).toBe(`"${sha256Hex(document.body)}"`);
		}
		expect(feed.manifest.lastModified).toEqual(new Date(Math.max(...[...feed.events.values()].map((document) => document.lastModified!.getTime()))));
	});

	test("is empty, without a Last-Modified, while no campaign has a public page", async () => {
		const feed = await buildPublicFeed();
		expect(feed.manifest.body).toBe("{}");
		expect(feed.manifest.lastModified).toBeUndefined();
		expect(feed.csv.body).toBe(`${PHISHING_CSV_HEADER.join(",")}\r\n`);
	});
});

describe("which sites and campaigns the feed holds", () => {
	test("a retracted site leaves the event and the CSV; a campaign left without sites leaves the manifest", async () => {
		const secret = secrets();
		const bot = everyIndicator(secret, "x")[0]!;
		const { campaignId } = await site(1n, "https://kit-one-test.com/", [bot]);
		await site(2n, "https://kit-two-test.com/", [bot]);
		const lone = await site(3n, "https://lone-test.net/", [{ kind: "registered_domain", value: "lone-test.net", links: true, evidence: {} }]);
		// As retraction does (abuse/retraction/retract.ts): the cases are retracted, then leave their campaigns.
		for (const id of [2n, 3n]) await SubmissionsEntity.update(id, { status: "retracted" });
		await CampaignRepository.removeRetracted({ submissionIds: [2n, 3n], members: [] });
		const feed = await buildPublicFeed();
		expect(Object.keys(manifestOf(feed))).toEqual([campaignEventUuid(campaignId)]);
		expect(feed.events.has(campaignEventUuid(lone.campaignId))).toBe(false);
		const urls = eventOf(feed, campaignId).Attribute.filter((attribute) => attribute.type === "url").map((attribute) => attribute.value);
		expect(urls).toEqual(["https://kit-one-test.com/"]);
		expect(parseCsv(feed.csv.body).slice(1).map((row) => row[0])).toEqual(["https://kit-one-test.com/"]);
	});

	test("a site taken down stays in its event, and the CSV marks it; last_seen is the latest check that found it serving", async () => {
		const secret = secrets();
		const bot = everyIndicator(secret, "x")[0]!;
		const { member: up, campaignId } = await site(1n, "https://kit-one-test.com/", [bot]);
		const { member: down } = await site(2n, "https://kit-two-test.com/", [bot]);
		const [upTarget] = await AbuseRepository.listTargets(up.reportId);
		const [downTarget] = await AbuseRepository.listTargets(down.reportId);
		await recordSiteCheck({ reportId: up.reportId, targetId: upTarget!.id }, { url: "https://kit-one-test.com/", state: "online", resolvedAddresses: [], domainStatuses: [], checkedAt: new Date("2026-11-20T10:00:00.000Z") });
		await recordSiteCheck({ reportId: down.reportId, targetId: downTarget!.id }, { url: "https://kit-two-test.com/", state: "online", resolvedAddresses: [], domainStatuses: [], checkedAt: new Date("2026-11-20T09:00:00.000Z") });
		await recordSiteCheck({ reportId: down.reportId, targetId: downTarget!.id }, { url: "https://kit-two-test.com/", state: "domain_suspended", resolvedAddresses: [], domainStatuses: ["client hold"], checkedAt: new Date("2026-11-21T08:00:00.000Z") });
		const feed = await buildPublicFeed();
		expect(eventOf(feed, campaignId).Attribute.filter((attribute) => attribute.type === "url").map((attribute) => attribute.value).sort()).toEqual(["https://kit-one-test.com/", "https://kit-two-test.com/"]);
		const rows = parseCsv(feed.csv.body);
		expect(rows[0]).toEqual([...PHISHING_CSV_HEADER]);
		const view = (await loadPublicCampaign(campaignId))!.view;
		const firstSeen = (url: string) => view.sites.find((each) => each.url === url)!.firstSeenAt;
		expect(rows.slice(1)).toEqual([
			["https://kit-one-test.com/", firstSeen("https://kit-one-test.com/"), "2026-11-20T10:00:00.000Z", "responding", `https://phishing.support/campaigns/${campaignId}`, BRAND.name],
			["https://kit-two-test.com/", firstSeen("https://kit-two-test.com/"), "", "taken_down", `https://phishing.support/campaigns/${campaignId}`, BRAND.name],
		]);
		// The check is a change the CSV shows, though the event's content and time stay.
		expect(feed.csv.lastModified).toEqual(new Date("2026-11-21T08:00:00.000Z") > feed.events.get(campaignEventUuid(campaignId))!.lastModified! ? new Date("2026-11-21T08:00:00.000Z") : feed.events.get(campaignEventUuid(campaignId))!.lastModified!);
	});

	test("a merged campaign's event is closed: its info and only attribute name the campaign that absorbed it, at the merge's time", async () => {
		const [a, b] = [secrets(), secrets()];
		const first = await site(1n, "https://kit-one-test.com/", [everyIndicator(a, "x")[0]!]);
		const second = await site(2n, "https://kit-two-test.com/", [everyIndicator(b, "x")[0]!]);
		expect(first.campaignId).not.toBe(second.campaignId);
		// A third site with both bots joins the two campaigns.
		const bridge = await site(3n, "https://bridge-test.com/", [everyIndicator(a, "x")[0]!, everyIndicator(b, "x")[0]!]);
		const absorbed = (await CampaignRepository.listAllCampaigns()).find((campaign) => campaign.mergedInto !== null)!;
		expect(absorbed.mergedInto).toBe(bridge.campaignId);
		expect([first.campaignId, second.campaignId]).toContain(absorbed.id);
		await CampaignRepository.saveDescription(bridge.campaignId, { title: "Parcel scam", summary: "Fake parcel fees.", siteCount: 3 });

		const feed = await buildPublicFeed();
		const closed = eventOf(feed, absorbed.id);
		expectMispCoreEvent(closed);
		expect(closed.info).toBe(`Phishing campaign ${absorbed.id}: merged into campaign ${bridge.campaignId} (Parcel scam)`);
		expect(closed.timestamp).toBe(Math.floor(absorbed.updatedAt.getTime() / 1000).toString());
		expect(attributes(closed)).toEqual([{ type: "link", category: "External analysis", value: `https://phishing.support/campaigns/${bridge.campaignId}`, to_ids: false }]);
		expect(closed.Attribute[0]!.comment).toBe(`Campaign ${bridge.campaignId} (MISP event ${campaignEventUuid(bridge.campaignId)}) now holds every site of this one`);
		const survivor = eventOf(feed, bridge.campaignId);
		expect(survivor.Attribute.filter((attribute) => attribute.type === "url").map((attribute) => attribute.value).sort()).toEqual(["https://bridge-test.com/", "https://kit-one-test.com/", "https://kit-two-test.com/"]);
		expect(Object.keys(manifestOf(feed)).sort()).toEqual([campaignEventUuid(absorbed.id), campaignEventUuid(bridge.campaignId)].sort());
		// Each site is one CSV row, under the surviving campaign.
		expect(parseCsv(feed.csv.body).slice(1).map((row) => row[4])).toEqual(Array(3).fill(`https://phishing.support/campaigns/${bridge.campaignId}`));
	});
});

describe("the CSV", () => {
	test("quotes commas, quotes and line breaks so every field reads back as written", async () => {
		const url = "https://kit-one-test.com/a,b?q=\"x\"";
		const { campaignId } = await site(1n, url, [{ kind: "registered_domain", value: "kit-one-test.com", links: true, evidence: {} }]);
		const body = (await buildPublicFeed()).csv.body;
		expect(body).toContain("\"Bank \"\"Best\"\", Inc.\"");
		expect(body.endsWith("\r\n")).toBe(true);
		const rows = parseCsv(body);
		expect(rows).toHaveLength(2);
		expect(rows[1]![0]).toBe("https://kit-one-test.com/a,b?q=redacted");
		expect(rows[1]![4]).toBe(`https://phishing.support/campaigns/${campaignId}`);
		expect(rows[1]![5]).toBe(BRAND.name);
	});
});

describe("no token, chat ID, channel or server ID, or IBAN in any file", () => {
	test("over campaigns showing every indicator kind with fresh secrets each", async () => {
		const published: Secrets[] = [];
		for (let index = 0; index < 6; index += 1) {
			const secret = secrets();
			published.push(secret);
			const domain = `kit-${index}-test.com`;
			// The fixed wallets, hashes and servers would link every site into one campaign: the first shows them, the others only their own values.
			const own = everyIndicator(secret, domain).filter((indicator) => index === 0 || !indicator.links || /^(?:telegram-bot|discord-webhook|iban):/.test(indicator.value) || indicator.kind === "registered_domain");
			await site(BigInt(index + 1), `https://${domain}/${Buffer.from(secret.victim).toString("base64url")}/login?email=${encodeURIComponent(secret.victim)}&session=${index}#${secret.victim}`, own);
		}
		// One merged campaign too, so closed events are covered.
		await site(100n, "https://bridge-test.com/", [everyIndicator(published[0]!, "x")[0]!, everyIndicator(published[1]!, "x")[0]!]);
		const feed = await buildPublicFeed();
		const files = [feed.manifest.body, feed.csv.body, ...[...feed.events.values()].map((document) => document.body)];
		expect(feed.events.size).toBe(6);
		expect((await CampaignRepository.listAllCampaigns()).filter((campaign) => campaign.mergedInto !== null)).toHaveLength(1);
		const all = files.join("\n");
		for (const secret of published) {
			for (const value of [secret.telegramSecret, `${secret.botId}:${secret.telegramSecret}`, secret.chatId, secret.chatId.replace(/^-/, ""), secret.discordToken, secret.guildId, secret.channelId, secret.iban]) {
				expect(all).not.toContain(value);
				expect(all).not.toContain(encodeURIComponent(value));
			}
			// The IDs themselves are published: they name the bot and webhook.
			expect(all).toContain(secret.botId);
			expect(all).toContain(secret.webhookId);
		}
		expect(all).not.toContain("api.telegram.org");
		expect(all).not.toContain("discord.com/api/webhooks");
		expect(all.toLowerCase()).not.toContain("iban");
		// No person's address or canary, in any form, in the feed or on the public pages.
		const pages = JSON.stringify(await Promise.all((await CampaignRepository.listAllCampaigns()).map((campaign) => getPublicCampaign(campaign.id))));
		for (const secret of published) {
			for (const value of personForms(secret)) {
				expect(all).not.toContain(value);
				expect(pages).not.toContain(value);
			}
		}
	});
});

describe("what the public sees of a site's address, and what its providers are told", () => {
	test("the page, the event and the CSV show the lure link without the victim's address; the dossier and the report keep it exactly", async () => {
		const secret = secrets();
		const lure = `https://entry-msftportal-test.com/gmail.html?email=${encodeURIComponent(secret.victim)}&sessionId=abc#x`;
		const { member, campaignId } = await site(1n, lure, everyIndicator(secret, "entry-msftportal-test.com"));
		const shown = "https://entry-msftportal-test.com/gmail.html?email=redacted&sessionId=redacted";
		const view = (await getPublicCampaign(campaignId))!;
		expect(view.sites.map((each) => each.url)).toEqual([shown]);
		const endpoints = view.technical.backends.flatMap((backend) => backend.details).filter(([label]) => label === "Endpoint" || label === "Malware URL");
		expect(endpoints).toContainEqual(["Endpoint", "https://collector-test.net/gate.php?login=redacted&step=redacted"]);
		expect(endpoints).toContainEqual(["Malware URL", "https://collector-test.net/redacted/stage2.exe"]);
		const feed = await buildPublicFeed();
		expect(eventOf(feed, campaignId).Attribute.filter((attribute) => attribute.type === "url").map((attribute) => attribute.value)).toContain(shown);
		expect(parseCsv(feed.csv.body)[1]![0]).toBe(shown);
		// What the authorities and the providers get is untouched.
		expect((await buildDossier(campaignId)).sites[0]!.url).toBe(lure);
		// The report normalizes away only the fragment, which never reaches a server.
		expect((await AbuseRepository.listTargets(member.reportId))[0]!.observedUrls).toEqual([lure.replace(/#.*$/, "")]);
	});

	test("a platform's own domain is never a domain attribute, whatever the indicator says", async () => {
		const { campaignId } = await site(1n, "https://kit.onrender.com/", [
			{ kind: "registered_domain", value: "onrender.com", links: true, evidence: {} },
			{ kind: "registered_domain", value: "pages.dev", links: true, evidence: {} },
			{ kind: "registered_domain", value: "kit-one-test.com", links: true, evidence: {} },
		]);
		const domains = eventOf(await buildPublicFeed(), campaignId).Attribute.filter((attribute) => attribute.type === "domain").map((attribute) => attribute.value);
		expect(domains).toEqual(["kit-one-test.com"]);
	});
});
