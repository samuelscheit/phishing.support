import { INDICATOR_LABELS, indicatorScope } from "../campaign/display";
import { operatorServerRoles } from "../campaign/schema";
import { defangCommand } from "../malware/defang";
import { plural, record, text } from "../util/values";
import type { DossierIndicator } from "./dossier";
import { germanDateTime, utc } from "./format";

const RECEIVER_LABEL: Readonly<Record<string, string>> = { iban: "IBAN", bitcoin: "Bitcoin-Adresse", tron: "TRON-Adresse", ethereum: "Ethereum-Adresse" };

type Language = "de" | "en";

/** A single, exhaustive interpretation for the authority's letter, PDFs, archive and other recipients. */
export function indicatorDescription(indicator: DossierIndicator, language: Language, withSecrets = true): string {
	const { kind, value, evidence, sites } = indicator;
	const de = language === "de";
	const label = INDICATOR_LABELS[kind][language];
	const reach = de ? `(${plural(sites.length, "Seite", "Seiten")})` : `(${plural(sites.length, "site", "sites")})`;
	switch (kind) {
		case "ad_pixel":
		case "ad_account":
		case "registered_domain":
			return `${label} ${value} ${reach}.`;
		case "origin_ip": {
			const asns = Array.isArray(evidence.asns) ? evidence.asns.map(record).map((asn) => `AS${asn.asn}${text(asn.name) ? ` ${asn.name}` : ""}`).join(", ") : "";
			const network = text(evidence.network) ? `, ${de ? "Netz" : "network"} ${evidence.network}` : "";
			const country = text(evidence.country) ? `, ${de ? "Land" : "country"} ${evidence.country}` : "";
			return `${label} ${value}${network}${asns ? `, ${asns}` : ""}${country} ${reach}.`;
		}
		case "payment_receiver": {
			const account = text(evidence.receiver) ?? value;
			const type = text(evidence.receiverKind) ?? "account";
			return de
				? `${RECEIVER_LABEL[type] ?? label} ${account} wird Besuchern als Zahlungsziel genannt ${reach}.`
				: `${label} ${account} (${type}) is named to visitors ${reach}.`;
		}
		case "delivery_command": {
			const template = text(evidence.template);
			const detail = template ? ` ${JSON.stringify(defangCommand(template))}` : "";
			return de
				? `Befehl zum Einfügen und Ausführen${detail} (SHA-256 der Vorlage ${value}) ${reach}.`
				: `Command visitors are asked to paste and run${detail} (template SHA-256 ${value}) ${reach}.`;
		}
		case "kit_fingerprint": {
			const size = evidence.size ?? "?";
			const shared = indicatorScope(indicator) === "direct";
			if (!shared && evidence.fileKind === "page_structure") return de
				? `Seitenvorlage (${evidence.tags ?? "?"} HTML-Elemente ohne Text und Attribute, SHA-256 ${value}) ${reach}.`
				: `Page template (${evidence.tags ?? "?"} HTML elements without text or attributes, SHA-256 ${value}) ${reach}.`;
			if (!shared && evidence.fileKind === "page_document") return de
				? `Seiteninhalt (HTML-Body, ${size} Byte, eigene Adresse ausgeblendet, SHA-256 ${value}) ${reach}.`
				: `Page body (HTML, ${size} bytes, own address masked, SHA-256 ${value}) ${reach}.`;
			if (evidence.fileKind === "page_structure") return de
				? `Identische Seitenvorlage (dieselben ${evidence.tags ?? "?"} HTML-Elemente in derselben Reihenfolge, ohne Text und Attribute; SHA-256 ${value}) ${reach}.`
				: `Identical page template (the same ${evidence.tags ?? "?"} HTML elements in the same order, text and attributes left out; SHA-256 ${value}) ${reach}.`;
			if (evidence.fileKind === "page_document") return de
				? `Identischer Seiteninhalt (HTML-Body, ${size} Byte; die eigene Adresse der Seite ausgeblendet; SHA-256 ${value}) ${reach}.`
				: `Identical page body (HTML, ${size} bytes; the page's own address masked; SHA-256 ${value}) ${reach}.`;
			const file = evidence.fileKind === "hidden_frame" ? (de ? "verborgenes Frame-Dokument" : "hidden frame document")
				: evidence.fileKind === "stylesheet" ? "Stylesheet" : de ? "Skript" : "script";
			const library = text(evidence.library) ? ` (${de ? "Fremdcode" : "third-party code"} ${evidence.library})` : "";
			return de
				? `${shared ? "Identische " : ""}Kit-Datei (${file}, ${size} Byte, SHA-256 ${value}) ${reach}${library}.`
				: `${shared ? "Identical kit file" : "Kit file"} (${file}, ${size} bytes, SHA-256 ${value}) ${reach}${library}.`;
		}
		case "operator_server":
			return serverDescription(indicator, reach, de, withSecrets);
	}
}

function serverDescription({ value, evidence }: DossierIndicator, reach: string, de: boolean, withSecrets: boolean): string {
	const at = text(evidence.observedAt);
	const observed = at ? (de ? `, beobachtet am ${germanDateTime(at)}` : `, observed ${utc(at)}`) : "";
	const receives = de ? "empfängt die Eingaben der Besucher" : "receives what visitors enter";
	if (evidence.backendKind === "telegram_bot") {
		const telegram = record(evidence.telegram);
		const bot = de ? "Telegram-Bot" : "Telegram bot";
		const username = text(telegram.username) ? ` (@${telegram.username})` : "";
		const chat = withSecrets && text(telegram.chatId) ? `, ${de ? "Ziel-Chat-ID" : "chat ID"} ${telegram.chatId}` : "";
		const token = withSecrets && text(telegram.token) ? `; ${de ? "Bot-Token" : "bot token"} ${telegram.token}` : "";
		return `${bot} ${value.replace(/^telegram-bot:/, "")}${username} ${receives} ${reach}${chat}${token}${observed}.`;
	}
	if (evidence.backendKind === "discord_webhook") {
		const discord = record(evidence.discord);
		const ids = [
			text(discord.guildId) && `${de ? "Server-ID" : "server ID"} ${discord.guildId}`,
			text(discord.channelId) && `${de ? "Kanal-ID" : "channel ID"} ${discord.channelId}`,
			!de && withSecrets && text(discord.token) && `token ${discord.token}`,
		].filter(Boolean).join(", ");
		return `${de ? "Discord-Webhook" : "Discord webhook"} ${value.replace(/^discord-webhook:/, "")}${ids ? ` (${ids})` : ""} ${receives} ${reach}${observed}.`;
	}
	const roles = operatorServerRoles(evidence);
	const delivered = record(evidence.delivered);
	const download = delivered.via === "offered_download";
	const delivery = de
		? `liefert die Schadsoftware, die Besucher ${download ? "herunterladen" : "ausführen"} sollen`
		: `delivers the malware visitors are made to ${download ? "download" : "run"}`;
	const does = [
		roles.includes("receives_data") && `${receives}${text(evidence.endpointUrl) ? ` ${de ? "über" : "via"} ${evidence.method ?? "POST"} ${evidence.endpointUrl}` : ""}${observed}`,
		roles.includes("delivers_malware") && `${delivery}${text(delivered.url) ? `, ${de ? "z. B." : "e.g."} ${delivered.url}` : ""}${text(delivered.sha256) ? ` (SHA-256 ${delivered.sha256})` : ""}`,
	].filter(Boolean).join(de ? " und " : " and ");
	return `Server ${value.replace(/^host:/, "")}${does ? ` ${does}` : ""} ${reach}.`;
}
