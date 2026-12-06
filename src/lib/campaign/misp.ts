import { isIP } from "node:net";

import { isPlatformHost } from "../network/registered_domain";
import { withoutBackendSecrets } from "../exfiltration/secrets";
import { publicUrl } from "../network/public_url";
import { serviceIdentity } from "../network/service_identity";
import type { DossierIndicator } from "../referral/dossier";
import { plural, record, text } from "../util/values";
import { uuidV5 } from "../util/uuid";
import type { PublicCampaignSource } from "./public_view";
import { operatorServerRoles, type Campaign } from "./schema";
import { publicCampaignUrl } from "./urls";

/**
 * A campaign as one MISP event (MISP core format, draft-dulaunoy-misp-core-format):
 * what its public page shows, as indicators defenders can block. TLP:CLEAR,
 * so never what the page holds back or only an authority gets: no bot or
 * webhook token, no chat, server or channel ID, no IBAN, no form values.
 */
type MispTag = { name: string; colour: string; exportable: true };

type MispAttribute = {
	uuid: string;
	type: MispAttributeType;
	category: MispCategory;
	value: string;
	to_ids: boolean;
	comment: string;
	timestamp: string;
	/** Inherit the event's. */
	distribution: "5";
	disable_correlation: false;
};

type MispAttributeType = "url" | "domain" | "hostname" | "ip-dst" | "sha256" | "btc" | "text" | "link";
type MispCategory = "Network activity" | "Payload delivery" | "Financial fraud" | "Social network" | "External analysis";

type MispOrg = { name: string; uuid: string };

export type MispEvent = {
	uuid: string;
	info: string;
	date: string;
	/** 2: medium. */
	threat_level_id: "2";
	/** 2: completed: every site was confirmed by its analysis. */
	analysis: "2";
	timestamp: string;
	publish_timestamp: string;
	published: true;
	/** 3: all communities. */
	distribution: "3";
	Orgc: MispOrg;
	Tag: MispTag[];
	Attribute: MispAttribute[];
};

/** A manifest.json entry: the event's head as MISP reads it before fetching the event file. */
export type MispManifestEntry = Pick<MispEvent, "info" | "Orgc" | "analysis" | "threat_level_id" | "timestamp" | "date" | "published" | "Tag"> & { "integrity:sha256": string };

/** Fixed forever: every event and attribute UUID of this service is derived from it, so a re-rendered feed never forks a MISP consumer's copy. */
const NAMESPACE = "6f1b8f63-2c4e-4c55-9b8e-5d0b3c7a91e4";

const ORGC: MispOrg = { name: serviceIdentity.name, uuid: uuidV5(`org:${serviceIdentity.url}`, NAMESPACE) };

const TAGS: MispTag[] = [
	{ name: "tlp:clear", colour: "#ffffff", exportable: true },
	{ name: "rsit:fraud=\"phishing\"", colour: "#c0392b", exportable: true },
];

/** The campaign's event UUID: the same id gives the same UUID, also after the campaign was merged away. */
export function campaignEventUuid(campaignId: bigint | string): string {
	return uuidV5(`campaign:${campaignId.toString()}`, NAMESPACE);
}

const seconds = (at: Date) => Math.floor(at.getTime() / 1000).toString();
const day = (at: Date | string) => new Date(at).toISOString().slice(0, 10);
const absolute = (path: string) => new URL(path, serviceIdentity.url).toString();

/** Attributes keyed by type and value: one value seen in two roles is one attribute naming both. */
class Attributes {
	private readonly byKey = new Map<string, Omit<MispAttribute, "comment"> & { comments: string[] }>();

	constructor(private readonly eventUuid: string, private readonly timestamp: string) {}

	add(type: MispAttributeType, category: MispCategory, value: string, toIds: boolean, comment: string) {
		const key = `${type}|${value}`;
		const existing = this.byKey.get(key);
		if (existing) {
			if (!existing.comments.includes(comment)) existing.comments.push(comment);
			existing.to_ids ||= toIds;
			return;
		}
		this.byKey.set(key, { uuid: uuidV5(key, this.eventUuid), type, category, value, to_ids: toIds, comments: [comment], timestamp: this.timestamp, distribution: "5", disable_correlation: false });
	}

	list(): MispAttribute[] {
		return [...this.byKey.values()].map(({ comments, ...attribute }) => ({ ...attribute, comment: comments.join("; ") }));
	}
}

const sitesOf = (indicator: DossierIndicator) => `seen on ${plural(indicator.sites.length, "site", "sites")}`;

function operatorServer(attributes: Attributes, indicator: DossierIndicator) {
	const evidence = indicator.evidence;
	// The ID names the bot or webhook; its token, chat and channel stay off the feed.
	if (evidence.backendKind === "telegram_bot") {
		const username = text(record(evidence.telegram).username);
		attributes.add("text", "Social network", indicator.value.replace(/^telegram-bot:/, ""), false, `Telegram bot ID${username ? ` (@${username})` : ""} receiving what visitors enter, ${sitesOf(indicator)}`);
		return;
	}
	if (evidence.backendKind === "discord_webhook") {
		attributes.add("text", "Social network", indicator.value.replace(/^discord-webhook:/, ""), false, `Discord webhook ID receiving what visitors enter, ${sitesOf(indicator)}`);
		return;
	}
	const host = indicator.value.replace(/^host:/, "");
	const roles = operatorServerRoles(evidence);
	const does = [roles.includes("receives_data") && "receives what visitors enter", roles.includes("delivers_malware") && "delivers malware"].filter(Boolean).join(" and ");
	attributes.add(isIP(host) ? "ip-dst" : "hostname", "Network activity", host, true, `Operator server that ${does || "serves the campaign"}, ${sitesOf(indicator)}`);
	const endpoint = text(evidence.endpointUrl);
	if (roles.includes("receives_data") && endpoint) attributes.add("url", "Network activity", publicUrl(endpoint), true, `Endpoint receiving what visitors enter (${text(evidence.method) ?? "POST"})`);
	const delivered = record(evidence.delivered);
	const malwareUrl = text(delivered.url) && publicUrl(text(delivered.url)!);
	const via = delivered.via === "offered_download" ? "offered for download" : "fetched by the command visitors are made to paste";
	if (malwareUrl) attributes.add("url", "Payload delivery", malwareUrl, true, `Malware ${via}`);
	if (text(delivered.sha256)) attributes.add("sha256", "Payload delivery", text(delivered.sha256)!, true, `Malware ${via}${malwareUrl ? ` from ${malwareUrl}` : ""}`);
}

const CRYPTO_CHAINS: Readonly<Record<string, string>> = { bitcoin: "Bitcoin", ethereum: "Ethereum", tron: "TRON" };

function paymentReceiver(attributes: Attributes, indicator: DossierIndicator) {
	const kind = text(indicator.evidence.receiverKind);
	const chain = kind && CRYPTO_CHAINS[kind];
	// An IBAN is a natural person's account as often as a mule's: never published.
	if (!chain) return;
	const value = text(indicator.evidence.receiver) ?? indicator.value.replace(/^[a-z]+:/, "");
	const comment = `${chain} wallet the pages ask visitors to pay, ${sitesOf(indicator)}`;
	if (kind === "bitcoin") attributes.add("btc", "Financial fraud", value, true, comment);
	else attributes.add("text", "Financial fraud", value, false, comment);
}

function kitFile(attributes: Attributes, indicator: DossierIndicator) {
	const kind = text(indicator.evidence.fileKind) ?? "file";
	// The page body with its own address masked and the tag structure are this service's own fingerprints: no file anyone else has hashes to them.
	if (kind === "page_document" || kind === "page_structure") return;
	let name = text(indicator.evidence.url) ?? "";
	try {
		name = new URL(name).pathname.split("/").filter(Boolean).at(-1) ?? name;
	} catch {
		// Keep what was stored.
	}
	attributes.add("sha256", "Payload delivery", indicator.value, true, `Phishing kit ${kind.replaceAll("_", " ")}${name ? ` ${name}` : ""}, ${sitesOf(indicator)}`);
}

function originIp(attributes: Attributes, indicator: DossierIndicator) {
	const evidence = indicator.evidence;
	const asns = Array.isArray(evidence.asns) ? evidence.asns.map((asn) => record(asn)).map((asn) => `AS${String(asn.asn)}${text(asn.name) ? ` ${asn.name}` : ""}`) : [];
	const network = [text(evidence.network), ...asns, text(evidence.country)].filter(Boolean).join(", ");
	// Shared hosting puts unrelated sites on one address: context, not a detection rule.
	attributes.add("ip-dst", "Network activity", indicator.value, false, `Server behind ${plural(indicator.sites.length, "site", "sites")}${network ? ` (${network})` : ""}; may be shared hosting`);
}

/** The campaign's event, from what its public page shows. Every value is TLP:CLEAR. */
export function campaignMispEvent({ dossier, view, changedAt }: PublicCampaignSource): MispEvent {
	const uuid = campaignEventUuid(view.campaignId);
	const timestamp = seconds(changedAt);
	const attributes = new Attributes(uuid, timestamp);
	attributes.add("link", "External analysis", publicCampaignUrl(view.campaignId), false, "Public campaign page with every site, its evidence and takedown status");
	for (const site of view.sites) {
		attributes.add("url", "Network activity", site.url, true, `Confirmed phishing site, first seen ${site.firstSeenAt}`);
		if (site.screenshotUrl && !site.blankCapture) attributes.add("link", "External analysis", absolute(site.screenshotUrl), false, `Screenshot of ${site.url}`);
	}
	for (const indicator of dossier.indicators) {
		// A platform's own domain (onrender.com, pages.dev) is every tenant's, never the operator's registration.
		if (indicator.kind === "registered_domain") {
			if (!isPlatformHost(indicator.value)) attributes.add("domain", "Network activity", indicator.value, true, `Domain registered for the campaign, ${sitesOf(indicator)}`);
		} else if (indicator.kind === "origin_ip") originIp(attributes, indicator);
		// Only what links sites is the operator's own: a shared platform host, a library or a platform-served file is not.
		else if (!indicator.links) continue;
		else if (indicator.kind === "operator_server") operatorServer(attributes, indicator);
		else if (indicator.kind === "payment_receiver") paymentReceiver(attributes, indicator);
		else if (indicator.kind === "kit_fingerprint") kitFile(attributes, indicator);
	}
	return withoutBackendSecrets(mispEvent({ uuid, info: `Phishing campaign ${view.campaignId}: ${view.title}`, date: day(dossier.firstSeenAt), timestamp }, attributes));
}

function mispEvent(head: Pick<MispEvent, "uuid" | "info" | "date" | "timestamp">, attributes: Attributes): MispEvent {
	return { ...head, threat_level_id: "2", analysis: "2", publish_timestamp: head.timestamp, published: true, distribution: "3", Orgc: ORGC, Tag: TAGS, Attribute: attributes.list() };
}

/** An event as the MISP feed format stores it, one document per event. */
export function mispEventDocument(event: MispEvent): string {
	return JSON.stringify({ Event: event });
}

/**
 * The event of a campaign another absorbed, closed: MISP never deletes an
 * event a feed stops listing, so a consumer holding it learns from the new
 * info and link where its sites went, and new consumers are not handed the
 * same sites twice. Its timestamp is the merge's.
 */
export function mergedMispEvent(absorbed: Pick<Campaign, "id" | "createdAt" | "updatedAt">, survivor: { campaignId: string; title: string }): MispEvent {
	const uuid = campaignEventUuid(absorbed.id);
	const timestamp = seconds(absorbed.updatedAt);
	const attributes = new Attributes(uuid, timestamp);
	attributes.add("link", "External analysis", publicCampaignUrl(survivor.campaignId), false, `Campaign ${survivor.campaignId} (MISP event ${campaignEventUuid(survivor.campaignId)}) now holds every site of this one`);
	return mispEvent({ uuid, info: `Phishing campaign ${absorbed.id.toString()}: merged into campaign ${survivor.campaignId} (${survivor.title})`, date: day(absorbed.createdAt), timestamp }, attributes);
}

/** The feed's manifest.json entry of an event, with the SHA-256 of the event file exactly as served. */
export function mispManifestEntry(event: MispEvent, fileSha256: string): MispManifestEntry {
	const { info, Orgc, analysis, threat_level_id, timestamp, date, published, Tag } = event;
	return { info, Orgc, analysis, threat_level_id, timestamp, date, published, Tag, "integrity:sha256": fileSha256 };
}
